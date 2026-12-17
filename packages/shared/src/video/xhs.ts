import path from "node:path";

import axios, { isAxiosError } from "axios";
import dayjs from "dayjs";
import filenamify from "filenamify";
import fs from "fs-extra";
import ffmpeg from "@renmu/fluent-ffmpeg";

import { TaskType } from "../enum.js";
import { AbstractTask, taskQueue } from "../task/core/index.js";
import { setFfmpegPath } from "../task/video.js";
import { replaceExtName, timemarkToSeconds, uuid } from "../utils/index.js";
import log from "../utils/log.js";

export const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36";

export const MANIFEST_TIMEOUT_MS = 15000;

export interface XhsReplayParseResult {
  videoId: string;
  title: string;
  duration: number;
  url: string;
}

export interface XhsFfmpegProgress {
  timemark?: string;
  percent?: number;
  currentKbps?: number;
  speed?: string;
}

export interface XhsFfmpegCommandLike {
  on(event: "start", listener: (commandLine: string) => void): this;
  on(event: "progress", listener: (progress: XhsFfmpegProgress) => void): this;
  on(event: "end", listener: () => void): this;
  on(event: "error", listener: (err: Error) => void): this;
  run(): void;
  kill(signal?: string): void;
  removeAllListeners(): this;
  _getArguments?: () => string[];
}

export function sanitizeXhsFileName(rawName: string): string {
  const sanitized = filenamify(rawName.trim(), { replacement: "_" }).trim();
  return sanitized || "小红书回放";
}

/**
 * 校验是否为小红书回放 CDN 的 m3u8 直链
 * 仅放行 http/https、xhscdn.com 或 *.xhscdn.com、路径以 .m3u8 结尾（忽略大小写，兼容 query）
 */
export function isXhsReplayM3u8Url(input: string): boolean {
  const trimmed = input?.trim();
  if (!trimmed) return false;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return false;
  }

  const hostname = parsed.hostname.toLowerCase();
  const isXhsCdnHost = hostname === "xhscdn.com" || hostname.endsWith(".xhscdn.com");
  if (!isXhsCdnHost) {
    return false;
  }

  return parsed.pathname.toLowerCase().endsWith(".m3u8");
}

function extractUrlMetadata(url: string): {
  roomId?: string;
  fileBaseName: string;
  urlTimestampMs?: number;
} {
  let pathname = "";
  try {
    pathname = new URL(url).pathname;
  } catch {
    pathname = url;
  }

  const roomMatch = pathname.match(/(?:^|\/)(\d{18})(?=\/)/);
  const roomId = roomMatch?.[1];

  const rawBase = decodeURIComponent(path.posix.basename(pathname));
  const fileBaseName = rawBase.replace(/\.m3u8$/i, "");

  const tsMatch = fileBaseName.match(/^(\d{13})(?:[_\-.]|$)/);
  let urlTimestampMs: number | undefined;
  if (tsMatch) {
    const ms = Number(tsMatch[1]);
    if (Number.isFinite(ms) && dayjs(ms).isValid()) {
      urlTimestampMs = ms;
    }
  }

  return { roomId, fileBaseName, urlTimestampMs };
}

/**
 * 解析小红书回放 m3u8 清单内容，校验合法性、计算总时长并生成可读默认文件名
 */
export function parseM3u8Content(content: string, url: string): XhsReplayParseResult {
  if (typeof content !== "string" || !content.trim()) {
    throw new Error("无效的小红书回放 m3u8 清单：内容为空");
  }

  const lines = content
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  if (lines.length === 0 || lines[0] !== "#EXTM3U") {
    throw new Error("无效的小红书回放 m3u8 清单：缺少 #EXTM3U 头");
  }

  let totalDuration = 0;
  let segmentCount = 0;
  let expectingSegmentUri = false;
  let firstProgramDateTime: dayjs.Dayjs | undefined;

  for (const line of lines) {
    if (line.startsWith("#EXT-X-PROGRAM-DATE-TIME:")) {
      if (!firstProgramDateTime) {
        const rawTime = line.slice("#EXT-X-PROGRAM-DATE-TIME:".length).trim();
        const parsed = dayjs(rawTime);
        if (rawTime && parsed.isValid()) {
          firstProgramDateTime = parsed;
        }
      }
      continue;
    }

    if (line.startsWith("#EXTINF:")) {
      const durationPart = line.slice("#EXTINF:".length).split(",")[0]?.trim();
      const secs = Number(durationPart);
      if (Number.isFinite(secs) && secs > 0) {
        totalDuration += secs;
        expectingSegmentUri = true;
      }
      continue;
    }

    if (line.startsWith("#")) {
      continue;
    }

    if (expectingSegmentUri) {
      segmentCount += 1;
      expectingSegmentUri = false;
    }
  }

  if (segmentCount === 0 || totalDuration <= 0) {
    throw new Error("无效的小红书回放 m3u8 清单：未找到有效视频分片");
  }

  const { roomId, fileBaseName, urlTimestampMs } = extractUrlMetadata(url);

  let formattedTime: string | undefined;
  if (firstProgramDateTime) {
    formattedTime = firstProgramDateTime.format("YYYYMMDD-HHmmss");
  } else if (urlTimestampMs !== undefined) {
    formattedTime = dayjs(urlTimestampMs).format("YYYYMMDD-HHmmss");
  }

  let rawTitle: string;
  if (formattedTime) {
    rawTitle = roomId ? `小红书回放_${roomId}_${formattedTime}` : `小红书回放_${formattedTime}`;
  } else {
    rawTitle = fileBaseName || "小红书回放";
  }

  const title = sanitizeXhsFileName(rawTitle);
  const videoId = roomId || fileBaseName || "xhs_replay";

  return {
    videoId,
    title,
    duration: Number(totalDuration.toFixed(3)),
    url,
  };
}

/**
 * 轻量预检并解析小红书回放 m3u8 直链
 */
export async function parseVideo(url: string): Promise<XhsReplayParseResult> {
  const trimmed = url.trim();
  if (!isXhsReplayM3u8Url(trimmed)) {
    throw new Error("不支持的小红书回放链接");
  }

  try {
    const res = await axios.get<string>(trimmed, {
      headers: {
        "User-Agent": DEFAULT_USER_AGENT,
      },
      timeout: MANIFEST_TIMEOUT_MS,
      responseType: "text",
      transformResponse: [(data) => data],
    });
    return parseM3u8Content(res.data, trimmed);
  } catch (err) {
    if (isAxiosError(err)) {
      if (err.code === "ECONNABORTED") {
        throw new Error("获取小红书回放清单超时，请检查网络或链接状态");
      }
      if (err.response?.status) {
        throw new Error(`获取小红书回放清单失败（HTTP ${err.response.status}），链接可能已失效`);
      }
      throw new Error(`获取小红书回放清单失败：${err.message}`);
    }
    throw err;
  }
}

/**
 * 构建 FFmpeg 输入参数对（原生支持 #EXT-X-BYTERANGE 与断连重连）
 */
export function buildXhsFfmpegInputOptionPairs(
  userAgent: string = DEFAULT_USER_AGENT,
): Array<[string, string]> {
  return [
    ["-user_agent", userAgent],
    ["-rw_timeout", "10000000"],
    ["-reconnect", "1"],
    ["-reconnect_streamed", "1"],
    ["-reconnect_delay_max", "3"],
  ];
}

/**
 * 校验并规范化分段时长（分钟），0 或未传表示不分段
 */
export function normalizeSegmentMinutes(segment?: unknown): number {
  if (segment === undefined || segment === null || segment === "") {
    return 0;
  }
  if (typeof segment !== "number" || !Number.isFinite(segment) || segment < 0) {
    throw new Error("分段时长必须为大于等于 0 的有限数值");
  }
  return segment;
}

/**
 * 构建 FFmpeg 输出参数（未分段为单文件 mp4，分段为按关键帧无损 segment mp4）
 */
export function buildXhsFfmpegOutputOptions(segmentMinutes: number = 0): string[] {
  const segment = normalizeSegmentMinutes(segmentMinutes);
  if (segment > 0) {
    return [
      "-c",
      "copy",
      "-f",
      "segment",
      "-segment_time",
      String(segment * 60),
      "-segment_start_number",
      "1",
      "-reset_timestamps",
      "1",
      "-segment_format",
      "mp4",
    ];
  }
  return ["-c", "copy", "-f", "mp4"];
}

/**
 * 统一解析最终单文件 .mp4 输出路径
 */
export function resolveSingleMp4Output(output: string): string {
  if (/\.mp4$/i.test(output)) {
    return output;
  }
  if (/\.ts$/i.test(output)) {
    return replaceExtName(output, ".mp4");
  }
  return `${output}.mp4`;
}

function escapeRegExp(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 构建分段输出文件名匹配正则：^<转义后的文件名>_\d+\.mp4$
 */
export function buildSegmentFileRegex(baseNameWithoutExt: string): RegExp {
  return new RegExp(`^${escapeRegExp(baseNameWithoutExt)}_\\d+\\.mp4$`, "i");
}

/**
 * 扫描目标目录中与指定前缀冲突的分段 mp4 文件
 */
export async function findConflictingSegmentFiles(
  saveDir: string,
  baseNameWithoutExt: string,
): Promise<string[]> {
  if (!(await fs.pathExists(saveDir))) {
    return [];
  }
  const entries = await fs.readdir(saveDir);
  const regex = buildSegmentFileRegex(baseNameWithoutExt);
  return entries.filter((name) => regex.test(name)).sort();
}

/**
 * 下载前校验输出文件是否存在冲突
 */
export async function assertNoOutputConflict(
  finalOutput: string,
  override: boolean = false,
  segmentMinutes: number = 0,
): Promise<void> {
  if (override) return;

  const segment = normalizeSegmentMinutes(segmentMinutes);
  if (segment > 0) {
    const saveDir = path.dirname(finalOutput);
    const baseNameWithoutExt = path.parse(finalOutput).name;
    const conflicts = await findConflictingSegmentFiles(saveDir, baseNameWithoutExt);
    if (conflicts.length > 0) {
      throw new Error(`${path.join(saveDir, conflicts[0])}已存在`);
    }
    return;
  }

  if (await fs.pathExists(finalOutput)) {
    throw new Error(`${finalOutput}已存在`);
  }
}

/**
 * 在目标目录同盘创建唯一临时隐藏目录
 */
export async function createTempWorkDir(saveDir: string): Promise<string> {
  await fs.ensureDir(saveDir);
  const tmpDir = path.join(saveDir, `.xhs_tmp_${uuid()}`);
  await fs.ensureDir(tmpDir);
  return tmpDir;
}

/**
 * 将临时目录中的成品 MP4 原子落盘至目标路径，并删除临时目录
 */
export async function commitSingleOutput(
  tmpFile: string,
  finalOutput: string,
  tmpDir: string,
  override: boolean = false,
): Promise<void> {
  if (!(await fs.pathExists(tmpFile))) {
    throw new Error(`下载完成但未找到临时输出文件：${tmpFile}`);
  }
  await assertNoOutputConflict(finalOutput, override, 0);
  await fs.move(tmpFile, finalOutput, { overwrite: override });
  await cleanupTempDir(tmpDir);
}

/**
 * 将临时目录中的全部分段 MP4 逐一重命名原子落盘至目标目录，并删除临时目录
 * 覆盖模式下仅覆盖本次新生成的分段，不主动删除超出本次段数的其他已有文件
 */
export async function commitSegmentOutputs(
  tmpDir: string,
  saveDir: string,
  baseNameWithoutExt: string,
  override: boolean = false,
): Promise<string[]> {
  if (!(await fs.pathExists(tmpDir))) {
    throw new Error(`下载完成但未找到临时目录：${tmpDir}`);
  }

  const entries = await fs.readdir(tmpDir);
  const segFiles = entries
    .map((name) => {
      const match = name.match(/^seg_(\d+)\.mp4$/i);
      if (!match) return null;
      return { name, seq: match[1], num: Number(match[1]) };
    })
    .filter((item): item is { name: string; seq: string; num: number } => item !== null)
    .sort((a, b) => a.num - b.num);

  if (segFiles.length === 0) {
    throw new Error(`下载完成但未找到分段输出文件：${tmpDir}`);
  }

  if (!override) {
    const conflicts = await findConflictingSegmentFiles(saveDir, baseNameWithoutExt);
    if (conflicts.length > 0) {
      throw new Error(`${path.join(saveDir, conflicts[0])}已存在`);
    }
  }

  const committed: string[] = [];
  for (const seg of segFiles) {
    const src = path.join(tmpDir, seg.name);
    const dest = path.join(saveDir, `${baseNameWithoutExt}_${seg.seq}.mp4`);
    await fs.move(src, dest, { overwrite: override });
    committed.push(dest);
  }

  await cleanupTempDir(tmpDir);
  return committed;
}

/**
 * 安全清理临时目录
 */
export async function cleanupTempDir(tmpDir?: string): Promise<void> {
  if (!tmpDir) return;
  try {
    if (await fs.pathExists(tmpDir)) {
      await fs.remove(tmpDir);
    }
  } catch (err) {
    log.warn(`清理小红书回放临时目录失败: ${tmpDir}`, err);
  }
}

/**
 * 根据总时长与 FFmpeg timemark 计算进度百分比（0 ~ 99.9）
 */
export function calculateXhsProgress(progress: XhsFfmpegProgress, duration?: number): number {
  if (duration && Number.isFinite(duration) && duration > 0 && progress.timemark) {
    const secs = timemarkToSeconds(progress.timemark);
    if (Number.isFinite(secs) && secs >= 0) {
      return Math.min(99.9, Math.max(0, Number(((secs / duration) * 100).toFixed(2))));
    }
  }
  if (typeof progress.percent === "number" && Number.isFinite(progress.percent)) {
    return Math.min(99.9, Math.max(0, Number(progress.percent.toFixed(2))));
  }
  return 0;
}

export function createXhsFfmpegCommand(
  url: string,
  tmpOutput: string,
  segmentMinutes: number = 0,
): XhsFfmpegCommandLike {
  const command = ffmpeg(url);
  for (const [flag, value] of buildXhsFfmpegInputOptionPairs()) {
    command.inputOption(flag, value);
  }
  command.outputOptions(buildXhsFfmpegOutputOptions(segmentMinutes));
  command.output(tmpOutput);
  return command as unknown as XhsFfmpegCommandLike;
}

export interface XhsDownloadTaskOptions {
  url: string;
  finalOutput: string;
  name: string;
  override?: boolean;
  duration?: number;
  segment?: number;
  prepareFfmpeg?: () => Promise<void>;
  createCommand?: (url: string, tmpOutput: string, segmentMinutes: number) => XhsFfmpegCommandLike;
}

/**
 * 小红书回放下载任务（单一 FFmpeg 任务，仅支持取消，不支持暂停）
 */
export class XhsDownloadVideoTask extends AbstractTask {
  type = TaskType.xhsDownload;
  command?: XhsFfmpegCommandLike;
  tmpDir?: string;
  private readonly url: string;
  private readonly finalOutput: string;
  private readonly override: boolean;
  private readonly duration?: number;
  private readonly segment: number;
  private readonly prepareFfmpeg: () => Promise<void>;
  private readonly createCommand: (
    url: string,
    tmpOutput: string,
    segmentMinutes: number,
  ) => XhsFfmpegCommandLike;
  private finalizing = false;

  constructor(options: XhsDownloadTaskOptions) {
    super();
    this.url = options.url;
    this.finalOutput = options.finalOutput;
    this.segment = normalizeSegmentMinutes(options.segment);
    this.output =
      this.segment > 0
        ? path.join(
            path.dirname(options.finalOutput),
            `${path.parse(options.finalOutput).name}_001.mp4`,
          )
        : options.finalOutput;
    this.override = Boolean(options.override);
    this.duration = options.duration;
    this.prepareFfmpeg = options.prepareFfmpeg ?? setFfmpegPath;
    this.createCommand = options.createCommand ?? createXhsFfmpegCommand;
    this.name = options.name;
    this.progress = 0;
    this.action = ["kill"];
  }

  exec() {
    if (this.status !== "pending") return;
    this.status = "running";
    this.progress = 0;
    this.startTime = Date.now();
    this.emitter.emit("task-start", { taskId: this.taskId });

    void this.startDownload();
  }

  private async startDownload() {
    try {
      await this.prepareFfmpeg();
      if (this.status !== "running") return;

      const saveDir = path.dirname(this.finalOutput);
      const baseName = path.basename(this.finalOutput);
      const tmpDir = await createTempWorkDir(saveDir);
      this.tmpDir = tmpDir;

      if (this.status !== "running") {
        await cleanupTempDir(tmpDir);
        this.tmpDir = undefined;
        return;
      }

      const tmpOutput =
        this.segment > 0 ? path.join(tmpDir, "seg_%03d.mp4") : path.join(tmpDir, baseName);
      const command = this.createCommand(this.url, tmpOutput, this.segment);
      this.command = command;

      if (command._getArguments) {
        log.info(`xhs download task ${this.taskId} args: ${command._getArguments().join(" ")}`);
      }

      command.on("start", (commandLine: string) => {
        log.info(`xhs download task ${this.taskId} start, command: ${commandLine}`);
      });

      command.on("progress", (progress: XhsFfmpegProgress) => {
        if (this.status !== "running") return;
        this.progress = calculateXhsProgress(progress, this.duration);
        const parts: string[] = [];
        if (progress.currentKbps !== undefined) {
          parts.push(`比特率: ${progress.currentKbps}kbits/s`);
        }
        if (progress.speed !== undefined) {
          parts.push(`速率: ${progress.speed}`);
        }
        if (parts.length > 0) {
          this.custsomProgressMsg = parts.join("   ");
        }
        this.emitter.emit("task-progress", { taskId: this.taskId });
      });

      command.on("end", () => {
        void this.handleCommandEnd(tmpOutput, tmpDir);
      });

      command.on("error", (err: Error) => {
        void this.handleCommandError(err, tmpDir);
      });

      command.run();
    } catch (err) {
      await this.handleCommandError(err, this.tmpDir);
    }
  }

  private async handleCommandEnd(tmpOutput: string, tmpDir: string) {
    if (this.finalizing) return;
    this.finalizing = true;
    try {
      if (this.status === "canceled") {
        await cleanupTempDir(tmpDir);
        return;
      }

      if (this.segment > 0) {
        const saveDir = path.dirname(this.finalOutput);
        const baseNameWithoutExt = path.parse(this.finalOutput).name;
        const committed = await commitSegmentOutputs(
          tmpDir,
          saveDir,
          baseNameWithoutExt,
          this.override,
        );
        this.output = committed[0];
        this.extra = {
          ...this.extra,
          outputs: committed,
          segment: this.segment,
        };
        log.info(`xhs download task ${this.taskId} completed (${committed.length} segments)`);
      } else {
        await commitSingleOutput(tmpOutput, this.finalOutput, tmpDir, this.override);
        this.output = this.finalOutput;
        log.info(`xhs download task ${this.taskId} completed: ${this.finalOutput}`);
      }

      this.status = "completed";
      this.progress = 100;
      this.endTime = Date.now();
      this.emitter.emit("task-end", { taskId: this.taskId });
    } catch (err) {
      await cleanupTempDir(tmpDir);
      if (this.status === "canceled") return;
      const errMsg = err instanceof Error ? err.message : String(err);
      log.error(`xhs download task ${this.taskId} commit error: ${errMsg}`);
      this.status = "error";
      this.error = errMsg;
      this.endTime = Date.now();
      this.emitter.emit("task-error", { taskId: this.taskId, error: errMsg });
    } finally {
      this.tmpDir = undefined;
      this.releaseCommand();
    }
  }

  private async handleCommandError(err: unknown, tmpDir?: string) {
    if (this.finalizing) return;
    this.finalizing = true;
    try {
      await cleanupTempDir(tmpDir ?? this.tmpDir);
      if (this.status === "canceled") {
        log.warn(`xhs download task ${this.taskId} canceled and cleaned up`);
        return;
      }
      const errMsg = err instanceof Error ? err.message : String(err);
      log.error(`xhs download task ${this.taskId} error: ${errMsg}`);
      this.status = "error";
      this.error = errMsg;
      this.endTime = Date.now();
      this.emitter.emit("task-error", { taskId: this.taskId, error: errMsg });
    } finally {
      this.tmpDir = undefined;
      this.releaseCommand();
    }
  }

  pause() {
    return false;
  }

  resume() {
    return false;
  }

  kill() {
    if (this.status === "completed" || this.status === "error" || this.status === "canceled") {
      return;
    }
    log.warn(`xhs download task ${this.taskId} killed`);
    const wasPending = this.status === "pending";
    this.status = "canceled";
    this.endTime = Date.now();

    if (wasPending || !this.command) {
      void cleanupTempDir(this.tmpDir);
      this.tmpDir = undefined;
      this.releaseCommand();
    } else {
      try {
        this.command.kill("SIGKILL");
      } catch (err) {
        log.warn(`xhs download task ${this.taskId} kill signal error`, err);
        void cleanupTempDir(this.tmpDir);
        this.tmpDir = undefined;
        this.releaseCommand();
      }
    }

    this.emitter.emit("task-cancel", { taskId: this.taskId, autoStart: true });
    return true;
  }

  releaseCommand() {
    if (!this.command) return;
    this.command.removeAllListeners();
    this.command = undefined;
  }
}

/**
 * 启动小红书回放 MP4 下载（支持单文件与按时长分段）并加入任务队列
 */
export async function download(
  output: string,
  url: string,
  options: {
    override?: boolean;
    duration?: number;
    segment?: number;
  } = {},
): Promise<XhsDownloadVideoTask> {
  const segment = normalizeSegmentMinutes(options.segment);
  const finalOutput = resolveSingleMp4Output(output);
  await assertNoOutputConflict(finalOutput, options.override, segment);

  const task = new XhsDownloadVideoTask({
    url,
    finalOutput,
    name: `下载任务：${path.parse(finalOutput).name}`,
    override: options.override,
    duration: options.duration,
    segment,
  });

  taskQueue.addTask(task, true);
  return task;
}

export default {
  isXhsReplayM3u8Url,
  parseM3u8Content,
  parseVideo,
  download,
};
