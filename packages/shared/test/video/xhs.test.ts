import { EventEmitter } from "node:events";
import os from "node:os";
import path from "node:path";

import axios from "axios";
import dayjs from "dayjs";
import fs from "fs-extra";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { APP_DEFAULT_CONFIG, TaskType } from "../../src/enum.js";
import {
  assertNoOutputConflict,
  buildXhsFfmpegInputOptionPairs,
  buildXhsFfmpegOutputOptions,
  calculateXhsProgress,
  createXhsFfmpegCommand,
  DEFAULT_USER_AGENT,
  findConflictingSegmentFiles,
  isXhsReplayM3u8Url,
  normalizeSegmentMinutes,
  parseM3u8Content,
  parseVideo,
  resolveSingleMp4Output,
  XhsDownloadVideoTask,
  type XhsFfmpegCommandLike,
} from "../../src/video/xhs.js";

const SAMPLE_XHS_URL =
  "https://xhslive-video.xhscdn.com/stream/47/281/176/570587802068629678/1797444344026_01eb22b6e03403c12f08c801a2800818da_176.m3u8";

const SAMPLE_BYTERANGE_M3U8 = [
  "#EXTM3U",
  "#EXT-X-VERSION:4",
  "#EXT-X-TARGETDURATION:11",
  "#EXT-X-MEDIA-SEQUENCE:0",
  "#EXT-X-PLAYLIST-TYPE:VOD",
  "#EXT-X-PROGRAM-DATE-TIME:2026-12-17T08:05:44.026Z",
  "#EXTINF:10.000,",
  "#EXT-X-BYTERANGE:1048576@0",
  "seg_000.ts",
  "#EXT-X-PROGRAM-DATE-TIME:2026-12-17T08:05:54.026Z",
  "#EXTINF:10.500,",
  "#EXT-X-BYTERANGE:1048576@1048576",
  "seg_000.ts",
  "#EXT-X-ENDLIST",
].join("\n");

class FakeFfmpegCommand extends EventEmitter implements XhsFfmpegCommandLike {
  runCalled = false;
  killedSignal?: string;
  onRun?: () => void;

  run() {
    this.runCalled = true;
    this.onRun?.();
  }

  kill(signal?: string) {
    this.killedSignal = signal;
    this.emit("error", new Error(`ffmpeg was killed with signal ${signal ?? "SIGKILL"}`));
  }
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error("waitForCondition timeout");
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("小红书回放 URL 识别", () => {
  it("放行合法的小红书 CDN m3u8 直链", () => {
    expect(isXhsReplayM3u8Url(SAMPLE_XHS_URL)).toBe(true);
    expect(isXhsReplayM3u8Url(`${SAMPLE_XHS_URL}?sign=abc123&t=999`)).toBe(true);
    expect(isXhsReplayM3u8Url("http://xhscdn.com/path/replay.M3U8")).toBe(true);
    expect(isXhsReplayM3u8Url("  https://SUB.XHSCDN.COM/a/b.m3u8?x=1  ")).toBe(true);
  });

  it("拒绝非小红书域名或非 m3u8 链接", () => {
    expect(isXhsReplayM3u8Url("https://example.com/live/replay.m3u8")).toBe(false);
    expect(isXhsReplayM3u8Url("https://evil-xhscdn.com/live/replay.m3u8")).toBe(false);
    expect(isXhsReplayM3u8Url("https://xhslive-video.xhscdn.com/live/replay.mp4")).toBe(false);
    expect(isXhsReplayM3u8Url("ftp://xhslive-video.xhscdn.com/live/replay.m3u8")).toBe(false);
    expect(isXhsReplayM3u8Url("not-a-url")).toBe(false);
    expect(isXhsReplayM3u8Url("")).toBe(false);
  });
});

describe("小红书回放 m3u8 清单解析与默认文件名", () => {
  it("解析 #EXT-X-BYTERANGE VOD 清单并优先使用首个 PROGRAM-DATE-TIME 与 room_id", () => {
    const result = parseM3u8Content(SAMPLE_BYTERANGE_M3U8, SAMPLE_XHS_URL);
    const expectedTime = dayjs("2026-12-17T08:05:44.026Z").format("YYYYMMDD-HHmmss");

    expect(result.videoId).toBe("570587802068629678");
    expect(result.duration).toBe(20.5);
    expect(result.title).toBe(`小红书回放_570587802068629678_${expectedTime}`);
    expect(result.url).toBe(SAMPLE_XHS_URL);
  });

  it("缺少 PROGRAM-DATE-TIME 时回退 URL 13 位毫秒时间戳", () => {
    const m3u8NoPdt = ["#EXTM3U", "#EXTINF:12.345,", "seg_000.ts", "#EXT-X-ENDLIST"].join("\n");
    const result = parseM3u8Content(m3u8NoPdt, SAMPLE_XHS_URL);
    const expectedTime = dayjs(1797444344026).format("YYYYMMDD-HHmmss");

    expect(result.duration).toBe(12.345);
    expect(result.title).toBe(`小红书回放_570587802068629678_${expectedTime}`);
  });

  it("无 room_id 但有时间戳时生成 小红书回放_<时间>", () => {
    const m3u8 = [
      "#EXTM3U",
      "#EXT-X-PROGRAM-DATE-TIME:2026-12-17T10:00:00Z",
      "#EXTINF:5.0,",
      "seg.ts",
      "#EXT-X-ENDLIST",
    ].join("\n");
    const url = "https://xhslive-video.xhscdn.com/custom/my_replay.m3u8";
    const result = parseM3u8Content(m3u8, url);
    const expectedTime = dayjs("2026-12-17T10:00:00Z").format("YYYYMMDD-HHmmss");

    expect(result.videoId).toBe("my_replay");
    expect(result.title).toBe(`小红书回放_${expectedTime}`);
  });

  it("非标准路径且无时间戳时回退 URL 尾段文件名", () => {
    const m3u8 = ["#EXTM3U", "#EXTINF:8.0,", "seg.ts", "#EXT-X-ENDLIST"].join("\n");
    const url = "https://xhslive-video.xhscdn.com/custom/replay_clip_01.m3u8?token=1";
    const result = parseM3u8Content(m3u8, url);

    expect(result.videoId).toBe("replay_clip_01");
    expect(result.title).toBe("replay_clip_01");
  });

  it("非法或无分片的清单直接抛出错误", () => {
    expect(() => parseM3u8Content("", SAMPLE_XHS_URL)).toThrow();
    expect(() => parseM3u8Content("<html>404</html>", SAMPLE_XHS_URL)).toThrow("#EXTM3U");
    expect(() => parseM3u8Content("#EXTM3U\n#EXT-X-ENDLIST", SAMPLE_XHS_URL)).toThrow(
      "未找到有效视频分片",
    );
  });
});

describe("parseVideo 网络预检", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("拉取清单并携带默认 User-Agent", async () => {
    const getSpy = vi.spyOn(axios, "get").mockResolvedValueOnce({
      data: SAMPLE_BYTERANGE_M3U8,
    } as any);

    const res = await parseVideo(SAMPLE_XHS_URL);
    expect(res.duration).toBe(20.5);
    expect(getSpy).toHaveBeenCalledWith(
      SAMPLE_XHS_URL,
      expect.objectContaining({
        headers: { "User-Agent": DEFAULT_USER_AGENT },
        responseType: "text",
      }),
    );
  });

  it("HTTP 404 时抛出可读错误", async () => {
    vi.spyOn(axios, "get").mockRejectedValueOnce({
      isAxiosError: true,
      response: { status: 404 },
      message: "Request failed with status code 404",
    });

    await expect(parseVideo(SAMPLE_XHS_URL)).rejects.toThrow("HTTP 404");
  });
});

describe("FFmpeg 参数构建与进度计算", () => {
  it("构建输入与单文件输出参数，且 User-Agent 保持为单个完整参数", () => {
    const inputPairs = buildXhsFfmpegInputOptionPairs();
    expect(inputPairs).toEqual([
      ["-user_agent", DEFAULT_USER_AGENT],
      ["-rw_timeout", "10000000"],
      ["-reconnect", "1"],
      ["-reconnect_streamed", "1"],
      ["-reconnect_delay_max", "3"],
    ]);
    expect(buildXhsFfmpegOutputOptions()).toEqual(["-c", "copy", "-f", "mp4"]);

    const cmd = createXhsFfmpegCommand(SAMPLE_XHS_URL, "/tmp/test.mp4");
    const args = cmd._getArguments?.() ?? [];
    const uaIdx = args.indexOf("-user_agent");
    expect(uaIdx).toBeGreaterThanOrEqual(0);
    expect(args[uaIdx + 1]).toBe(DEFAULT_USER_AGENT);
    expect(args).toContain("-rw_timeout");
    expect(args).toContain("10000000");
    expect(args).toContain("-reconnect");
    expect(args).toContain("-reconnect_streamed");
    expect(args).toContain("-reconnect_delay_max");
    expect(args).toContain("-c");
    expect(args).toContain("copy");
    expect(args).toContain("-f");
    expect(args).toContain("mp4");
  });

  it("优先按总时长与 timemark 计算百分比，兜底 percent", () => {
    expect(calculateXhsProgress({ timemark: "00:01:00.00" }, 120)).toBe(50);
    expect(calculateXhsProgress({ timemark: "00:02:30.00" }, 120)).toBe(99.9);
    expect(calculateXhsProgress({ percent: 42.346 })).toBe(42.35);
    expect(calculateXhsProgress({})).toBe(0);
  });

  it("单文件输出路径统一为 .mp4 且不误删文件名中的点号", () => {
    expect(resolveSingleMp4Output("/dir/video.ts")).toBe("/dir/video.mp4");
    expect(resolveSingleMp4Output("/dir/video.mp4")).toBe("/dir/video.mp4");
    expect(resolveSingleMp4Output("/dir/video_v1.2")).toBe("/dir/video_v1.2.mp4");
  });
});

describe("文件冲突校验与 XhsDownloadVideoTask 生命周期", () => {
  let workDir: string;

  beforeEach(async () => {
    workDir = await fs.mkdtemp(path.join(os.tmpdir(), "xhs-download-test-"));
  });

  afterEach(async () => {
    await fs.remove(workDir);
  });

  it("跳过模式下目标文件存在则报错拦截，覆盖模式放行", async () => {
    const existing = path.join(workDir, "replay.mp4");
    await fs.writeFile(existing, "old");

    await expect(assertNoOutputConflict(existing, false)).rejects.toThrow("已存在");
    await expect(assertNoOutputConflict(existing, true)).resolves.toBeUndefined();
  });

  it("仅开放取消操作，不支持暂停与恢复", () => {
    const task = new XhsDownloadVideoTask({
      url: SAMPLE_XHS_URL,
      finalOutput: path.join(workDir, "a.mp4"),
      name: "下载任务：a",
    });

    expect(task.type).toBe(TaskType.xhsDownload);
    expect(task.action).toEqual(["kill"]);
    expect(task.pause()).toBe(false);
    expect(task.resume()).toBe(false);
  });

  it("正常完成时写入同盘临时目录、更新进度、原子落盘并删除临时目录", async () => {
    const finalOutput = path.join(workDir, "replay.mp4");
    let capturedTmpOutput = "";
    const fakeCmd = new FakeFfmpegCommand();

    const task = new XhsDownloadVideoTask({
      url: SAMPLE_XHS_URL,
      finalOutput,
      name: "下载任务：replay",
      duration: 100,
      prepareFfmpeg: async () => {},
      createCommand: (_url, tmpOutput) => {
        capturedTmpOutput = tmpOutput;
        return fakeCmd;
      },
    });

    const endEvents: string[] = [];
    task.on("task-end", ({ taskId }) => endEvents.push(taskId));

    task.exec();
    await waitForCondition(() => fakeCmd.runCalled);

    expect(path.dirname(capturedTmpOutput)).toContain(".xhs_tmp_");
    expect(path.dirname(path.dirname(capturedTmpOutput))).toBe(workDir);

    fakeCmd.emit("progress", { timemark: "00:00:50.00", currentKbps: 2000, speed: "2.5x" });
    expect(task.progress).toBe(50);

    await fs.writeFile(capturedTmpOutput, "mp4-binary-data");
    fakeCmd.emit("end");

    await waitForCondition(() => task.status === "completed");

    expect(task.progress).toBe(100);
    expect(endEvents).toEqual([task.taskId]);
    expect(await fs.readFile(finalOutput, "utf8")).toBe("mp4-binary-data");
    expect(await fs.pathExists(path.dirname(capturedTmpOutput))).toBe(false);
  });

  it("覆盖模式下正常完成时原子覆盖已有目标文件", async () => {
    const finalOutput = path.join(workDir, "overwrite.mp4");
    await fs.writeFile(finalOutput, "old-content");
    let capturedTmpOutput = "";
    const fakeCmd = new FakeFfmpegCommand();

    const task = new XhsDownloadVideoTask({
      url: SAMPLE_XHS_URL,
      finalOutput,
      name: "下载任务：overwrite",
      override: true,
      prepareFfmpeg: async () => {},
      createCommand: (_url, tmpOutput) => {
        capturedTmpOutput = tmpOutput;
        return fakeCmd;
      },
    });

    task.exec();
    await waitForCondition(() => fakeCmd.runCalled);
    await fs.writeFile(capturedTmpOutput, "new-content");
    fakeCmd.emit("end");
    await waitForCondition(() => task.status === "completed");

    expect(await fs.readFile(finalOutput, "utf8")).toBe("new-content");
    expect(await fs.pathExists(path.dirname(capturedTmpOutput))).toBe(false);
  });

  it("运行中取消时彻底清理临时目录且不破坏已有目标文件", async () => {
    const finalOutput = path.join(workDir, "existing.mp4");
    await fs.writeFile(finalOutput, "original-content");

    let capturedTmpOutput = "";
    const fakeCmd = new FakeFfmpegCommand();

    const task = new XhsDownloadVideoTask({
      url: SAMPLE_XHS_URL,
      finalOutput,
      name: "下载任务：existing",
      override: true,
      prepareFfmpeg: async () => {},
      createCommand: (_url, tmpOutput) => {
        capturedTmpOutput = tmpOutput;
        return fakeCmd;
      },
    });

    const cancelEvents: string[] = [];
    const errorEvents: string[] = [];
    task.on("task-cancel", ({ taskId }) => cancelEvents.push(taskId));
    task.on("task-error", ({ taskId }) => errorEvents.push(taskId));

    task.exec();
    await waitForCondition(() => fakeCmd.runCalled);

    await fs.writeFile(capturedTmpOutput, "partial-data");
    task.kill();

    await waitForCondition(() => !fs.existsSync(path.dirname(capturedTmpOutput)));

    expect(task.status).toBe("canceled");
    expect(fakeCmd.killedSignal).toBe("SIGKILL");
    expect(cancelEvents).toEqual([task.taskId]);
    expect(errorEvents).toEqual([]);
    expect(await fs.readFile(finalOutput, "utf8")).toBe("original-content");
  });

  it("FFmpeg 报错时彻底清理临时目录且不破坏已有目标文件", async () => {
    const finalOutput = path.join(workDir, "existing.mp4");
    await fs.writeFile(finalOutput, "original-content");

    let capturedTmpOutput = "";
    const fakeCmd = new FakeFfmpegCommand();

    const task = new XhsDownloadVideoTask({
      url: SAMPLE_XHS_URL,
      finalOutput,
      name: "下载任务：existing",
      override: true,
      prepareFfmpeg: async () => {},
      createCommand: (_url, tmpOutput) => {
        capturedTmpOutput = tmpOutput;
        return fakeCmd;
      },
    });

    const errorEvents: string[] = [];
    task.on("task-error", ({ error }) => errorEvents.push(error));

    task.exec();
    await waitForCondition(() => fakeCmd.runCalled);

    await fs.writeFile(capturedTmpOutput, "broken-data");
    fakeCmd.emit("error", new Error("network reset"));

    await waitForCondition(() => task.status === "error");

    expect(errorEvents[0]).toContain("network reset");
    expect(await fs.pathExists(path.dirname(capturedTmpOutput))).toBe(false);
    expect(await fs.readFile(finalOutput, "utf8")).toBe("original-content");
  });
});

describe("小红书回放按时长分段配置与参数", () => {
  it("默认下载配置 segment 为 0（不分段）", () => {
    expect(APP_DEFAULT_CONFIG.tool.download.segment).toBe(0);
  });

  it("校验分段时长参数（非负有限数值）", () => {
    expect(normalizeSegmentMinutes(undefined)).toBe(0);
    expect(normalizeSegmentMinutes(0)).toBe(0);
    expect(normalizeSegmentMinutes(30)).toBe(30);
    expect(() => normalizeSegmentMinutes(-1)).toThrow("大于等于 0");
    expect(() => normalizeSegmentMinutes(Number.NaN)).toThrow("大于等于 0");
    expect(() => normalizeSegmentMinutes(Number.POSITIVE_INFINITY)).toThrow("大于等于 0");
    expect(() => normalizeSegmentMinutes("30")).toThrow("大于等于 0");
  });

  it("segment > 0 时构建无损按时长分段 FFmpeg 参数", () => {
    const outOpts = buildXhsFfmpegOutputOptions(30);
    expect(outOpts).toEqual([
      "-c",
      "copy",
      "-f",
      "segment",
      "-segment_time",
      "1800",
      "-segment_start_number",
      "1",
      "-reset_timestamps",
      "1",
      "-segment_format",
      "mp4",
    ]);

    const cmd = createXhsFfmpegCommand(SAMPLE_XHS_URL, "/tmp/seg_%03d.mp4", 30);
    const args = cmd._getArguments?.() ?? [];
    expect(args).toContain("-f");
    expect(args).toContain("segment");
    expect(args).toContain("-segment_time");
    expect(args).toContain("1800");
    expect(args).toContain("-segment_start_number");
    expect(args).toContain("1");
    expect(args).toContain("-reset_timestamps");
    expect(args).toContain("-segment_format");
  });
});

describe("分段冲突检测与多段 MP4 落盘/清理", () => {
  let workDir: string;

  beforeEach(async () => {
    workDir = await fs.mkdtemp(path.join(os.tmpdir(), "xhs-segment-test-"));
  });

  afterEach(async () => {
    await fs.remove(workDir);
  });

  it("扫描同前缀分段文件（兼容含正则特殊字符的文件名）并按覆盖策略拦截或放行", async () => {
    const prefix = "小红书回放_[test](1)";
    const finalOutput = path.join(workDir, `${prefix}.mp4`);
    await fs.writeFile(path.join(workDir, `${prefix}.mp4`), "single");
    await fs.writeFile(path.join(workDir, `${prefix}_001.mp4`), "seg1");
    await fs.writeFile(path.join(workDir, `${prefix}_002.mp4`), "seg2");
    await fs.writeFile(path.join(workDir, `other_001.mp4`), "other");

    const conflicts = await findConflictingSegmentFiles(workDir, prefix);
    expect(conflicts).toEqual([`${prefix}_001.mp4`, `${prefix}_002.mp4`]);

    await expect(assertNoOutputConflict(finalOutput, false, 30)).rejects.toThrow("_001.mp4已存在");
    await expect(assertNoOutputConflict(finalOutput, true, 30)).resolves.toBeUndefined();
  });

  it("分段模式完成后在临时目录重命名落盘为 _001/_002 并删除临时目录", async () => {
    const finalOutput = path.join(workDir, "100%回放.mp4");
    let capturedTmpOutput = "";
    let capturedSegment = 0;
    const fakeCmd = new FakeFfmpegCommand();

    const task = new XhsDownloadVideoTask({
      url: SAMPLE_XHS_URL,
      finalOutput,
      name: "下载任务：100%回放",
      segment: 30,
      duration: 3600,
      prepareFfmpeg: async () => {},
      createCommand: (_url, tmpOutput, segmentMinutes) => {
        capturedTmpOutput = tmpOutput;
        capturedSegment = segmentMinutes;
        return fakeCmd;
      },
    });

    task.exec();
    await waitForCondition(() => fakeCmd.runCalled);

    expect(capturedSegment).toBe(30);
    expect(path.basename(capturedTmpOutput)).toBe("seg_%03d.mp4");

    const tmpDir = path.dirname(capturedTmpOutput);
    await fs.writeFile(path.join(tmpDir, "seg_001.mp4"), "part-1");
    await fs.writeFile(path.join(tmpDir, "seg_002.mp4"), "part-2");
    fakeCmd.emit("end");

    await waitForCondition(() => task.status === "completed");

    expect(task.output).toBe(path.join(workDir, "100%回放_001.mp4"));
    expect(await fs.readFile(path.join(workDir, "100%回放_001.mp4"), "utf8")).toBe("part-1");
    expect(await fs.readFile(path.join(workDir, "100%回放_002.mp4"), "utf8")).toBe("part-2");
    expect(await fs.pathExists(tmpDir)).toBe(false);
  });

  it("短于分段时长的视频开启分段后统一产出 _001.mp4", async () => {
    const finalOutput = path.join(workDir, "short.mp4");
    let capturedTmpDir = "";
    const fakeCmd = new FakeFfmpegCommand();

    const task = new XhsDownloadVideoTask({
      url: SAMPLE_XHS_URL,
      finalOutput,
      name: "下载任务：short",
      segment: 60,
      prepareFfmpeg: async () => {},
      createCommand: (_url, tmpOutput) => {
        capturedTmpDir = path.dirname(tmpOutput);
        return fakeCmd;
      },
    });

    task.exec();
    await waitForCondition(() => fakeCmd.runCalled);

    await fs.writeFile(path.join(capturedTmpDir, "seg_001.mp4"), "only-one");
    fakeCmd.emit("end");

    await waitForCondition(() => task.status === "completed");

    expect(await fs.readFile(path.join(workDir, "short_001.mp4"), "utf8")).toBe("only-one");
    expect(await fs.pathExists(finalOutput)).toBe(false);
    expect(await fs.pathExists(capturedTmpDir)).toBe(false);
  });

  it("覆盖模式下仅覆盖本次新生成的分段，不误删超出本次段数的旧文件", async () => {
    const finalOutput = path.join(workDir, "replay.mp4");
    await fs.writeFile(path.join(workDir, "replay_001.mp4"), "old-1");
    await fs.writeFile(path.join(workDir, "replay_002.mp4"), "old-2");
    await fs.writeFile(path.join(workDir, "replay_003.mp4"), "old-3-keep");

    let capturedTmpDir = "";
    const fakeCmd = new FakeFfmpegCommand();

    const task = new XhsDownloadVideoTask({
      url: SAMPLE_XHS_URL,
      finalOutput,
      name: "下载任务：replay",
      override: true,
      segment: 30,
      prepareFfmpeg: async () => {},
      createCommand: (_url, tmpOutput) => {
        capturedTmpDir = path.dirname(tmpOutput);
        return fakeCmd;
      },
    });

    task.exec();
    await waitForCondition(() => fakeCmd.runCalled);

    await fs.writeFile(path.join(capturedTmpDir, "seg_001.mp4"), "new-1");
    await fs.writeFile(path.join(capturedTmpDir, "seg_002.mp4"), "new-2");
    fakeCmd.emit("end");

    await waitForCondition(() => task.status === "completed");

    expect(await fs.readFile(path.join(workDir, "replay_001.mp4"), "utf8")).toBe("new-1");
    expect(await fs.readFile(path.join(workDir, "replay_002.mp4"), "utf8")).toBe("new-2");
    expect(await fs.readFile(path.join(workDir, "replay_003.mp4"), "utf8")).toBe("old-3-keep");
    expect(await fs.pathExists(capturedTmpDir)).toBe(false);
  });

  it("分段下载取消时彻底清理临时目录内的全部半成品且不破坏已有文件", async () => {
    const finalOutput = path.join(workDir, "replay.mp4");
    await fs.writeFile(path.join(workDir, "replay_001.mp4"), "existing-1");

    let capturedTmpDir = "";
    const fakeCmd = new FakeFfmpegCommand();

    const task = new XhsDownloadVideoTask({
      url: SAMPLE_XHS_URL,
      finalOutput,
      name: "下载任务：replay",
      override: true,
      segment: 30,
      prepareFfmpeg: async () => {},
      createCommand: (_url, tmpOutput) => {
        capturedTmpDir = path.dirname(tmpOutput);
        return fakeCmd;
      },
    });

    task.exec();
    await waitForCondition(() => fakeCmd.runCalled);

    await fs.writeFile(path.join(capturedTmpDir, "seg_001.mp4"), "partial-1");
    await fs.writeFile(path.join(capturedTmpDir, "seg_002.mp4"), "partial-2");
    task.kill();

    await waitForCondition(() => !fs.existsSync(capturedTmpDir));

    expect(task.status).toBe("canceled");
    expect(await fs.readFile(path.join(workDir, "replay_001.mp4"), "utf8")).toBe("existing-1");
    expect(await fs.pathExists(path.join(workDir, "replay_002.mp4"))).toBe(false);
  });
});
