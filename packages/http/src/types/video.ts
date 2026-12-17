import videoSub from "@biliLive-tools/shared/video/videoSub.js";

type Platform =
  | "douyu"
  | "bilibili"
  | "huya"
  | "bilibiliLive"
  | "kuaishou"
  | "douyinLive"
  | "xhsLive";

export type VideoAPI = {
  parseVideo: {
    Args: { url: string };
    Resp: {
      platform: Platform;
      videoId: string;
      title: string;
      resolutions: { label: string; value: string }[];
      parts: {
        name: string;
        partId: string;
        isEditing: boolean;
        subtitles?: { label: string; value: string }[];
        extra?: Record<string, any>;
      }[];
      extra?: Record<string, any>;
    };
  };
  downloadVideo: {
    Args: {
      id: string;
      platform: Platform;
      savePath: string;
      filename: string;
      resolution?: string;
      extra?: Record<string, any>;
      danmu: "none" | "xml";
      override: boolean;
      onlyAudio?: boolean;
      subtitleLang?: string;
      onlyDanmu?: boolean;
      /** 分段时长（分钟），0 或未传表示不分段 */
      segment?: number;
    };
  };
  SubList: {
    Args: {};
    Resp: ReturnType<(typeof videoSub)["list"]>;
  };
  SubAdd: {
    Args: Parameters<(typeof videoSub)["add"]>[0];
    Resp: number;
  };
  SubRemove: {
    Args: { id: number };
    Resp: number;
  };
  SubUpdate: {
    Args: Parameters<(typeof videoSub)["update"]>[0];
    Resp: number;
  };
  SubParse: {
    Args: { url: string };
    Resp: Parameters<(typeof videoSub)["add"]>[0];
  };
};
