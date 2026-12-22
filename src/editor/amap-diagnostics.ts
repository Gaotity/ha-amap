import { isPlainObject } from "es-toolkit";
import { fetchAmapRaw } from "../amap/http-client";

export type AmapKnownErrorCode =
  | "10001"
  | "10002"
  | "10003"
  | "10004"
  | "10006"
  | "10008"
  | "10009"
  | "10012";

export type AmapDiagnosticCode =
  | "10000"
  | AmapKnownErrorCode
  | "EMPTY_KEY"
  | "INVALID_STYLE"
  | "TIMEOUT"
  | "NETWORK_ERROR"
  | "HTTP_ERROR"
  | "UNKNOWN"
  | (string & {});

export interface AmapDiagnosticGuidance {
  code: AmapKnownErrorCode;
  info: string;
  title: string;
  detail: string;
}

export interface AmapDiagnosticResult {
  ok: boolean;
  code: string;
  info: string;
  title: string;
  detail: string;
  endpoint?: string;
}

export interface RunAmapDiagnosticOptions {
  amapKey?: string;
  securityJsCode?: string;
  serviceHost?: string;
  mapStyle?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

const DEFAULT_HOST = "https://webapi.amap.com";
const DEFAULT_TIMEOUT_MS = 6000;
const STYLE_PREFIX = "amap://styles/";

const GUIDANCE_ROWS: ReadonlyArray<readonly [AmapKnownErrorCode, string, string, string]> = [
  ["10001", "INVALID_USER_KEY", "Key 无效 (10001)", "请核对高德 Key 并确认已启用。"],
  ["10002", "SERVICE_NOT_AVAILABLE", "服务不可用 (10002)", "请检查高德控制台服务权限。"],
  ["10003", "DAILY_QUERY_OVER_LIMIT", "今日配额已满 (10003)", "已达每日限额，次日零点恢复。"],
  ["10004", "ACCESS_TOO_FREQUENT", "请求过频 (10004)", "QPS 超限，请稍后再试。"],
  ["10006", "INVALID_USER_DOMAIN", "域名白名单失败 (10006)", "请清空控制台域名白名单（留空），仅用 securityJsCode 或 serviceHost。"],
  ["10008", "INVALID_USER_SCODE", "安全密钥失败 (10008)", "securityJsCode 未匹配或注入晚于脚本，请成对保存后刷新。"],
  ["10009", "USERKEY_PLAT_NOMATCH", "Key 类型错误 (10009)", "错选了 Web服务 Key，请改用「Web端(JS API)」Key。"],
  ["10012", "INSUFFICIENT_PRIVILEGES", "Key 权限不足 (10012)", "请确认「Web端(JS API)」Key 已开启样式权限。"],
];

/** Holds help text for AMap error codes. */
export const AMAP_ERROR_GUIDANCE = Object.fromEntries(
  GUIDANCE_ROWS.map(([code, info, title, detail]) => [code, { code, info, title, detail }]),
) as Record<AmapKnownErrorCode, AmapDiagnosticGuidance>;

const INFO_TO_CODE = Object.fromEntries(
  GUIDANCE_ROWS.map(([code, info]) => [info, code]),
) as Record<string, AmapKnownErrorCode>;

const CODE_RE = /\b(10001|10002|10003|10004|10006|10008|10009|10012)\b/;

function mkErr(
  code: string,
  info: string,
  title: string,
  detail: string,
  endpoint?: string,
): AmapDiagnosticResult {
  return endpoint ? { ok: false, code, info, title, detail, endpoint } : { ok: false, code, info, title, detail };
}

function fromGuidance(g: AmapDiagnosticGuidance, info?: string): AmapDiagnosticResult {
  return mkErr(g.code, info || g.info, g.title, g.detail);
}

function classifyText(raw: string): AmapDiagnosticResult {
  const s = raw.trim();
  if (!s) {
    return mkErr("UNKNOWN", "UNKNOWN_ERROR", "高德连通性检测失败", "未收到有效错误信息，请检查网络与 Key 配置。");
  }
  if (s.startsWith("{")) {
    try {
      const parsed = JSON.parse(s) as unknown;
      if (isPlainObject(parsed)) {
        return classifyObj(parsed);
      }
    } catch {
      // Use a text match when JSON parse gives an error.
    }
  }
  const codeHit = CODE_RE.exec(s)?.[1] as AmapKnownErrorCode | undefined;
  if (codeHit) {
    return fromGuidance(AMAP_ERROR_GUIDANCE[codeHit]);
  }
  const upper = s.toUpperCase();
  for (const [info, code] of Object.entries(INFO_TO_CODE)) {
    if (upper.includes(info)) {
      return fromGuidance(AMAP_ERROR_GUIDANCE[code], info);
    }
  }
  if (/timeout|timed out|abort/i.test(s)) {
    return mkErr("TIMEOUT", "TIMEOUT", "请求超时", "请检查网络或 serviceHost。");
  }
  if (/failed to fetch|network|econnrefused|enotfound|load failed/i.test(s)) {
    return mkErr("NETWORK_ERROR", s, "网络请求失败", "无法连接高德接口，请检查网络或 serviceHost。");
  }
  return mkErr("UNKNOWN", s, "高德连通性检测失败", s);
}

function classifyObj(obj: Record<string, unknown>): AmapDiagnosticResult {
  const rawCode = obj.infocode ?? obj.code;
  const code = rawCode !== undefined && rawCode !== null ? String(rawCode).trim() : "";
  const info = typeof obj.info === "string" ? obj.info.trim() : "";
  const msg = typeof obj.message === "string" ? obj.message.trim() : "";

  if (code && code in AMAP_ERROR_GUIDANCE) {
    return fromGuidance(AMAP_ERROR_GUIDANCE[code as AmapKnownErrorCode], info);
  }
  const byInfo = info ? INFO_TO_CODE[info.toUpperCase()] : undefined;
  if (byInfo) {
    return fromGuidance(AMAP_ERROR_GUIDANCE[byInfo], info);
  }
  if (code || info) {
    return mkErr(
      code || "UNKNOWN",
      info || msg || "AMAP_ERROR",
      code ? `高德接口返回错误 (${code})` : "高德接口返回错误",
      msg || `请核对 Key、securityJsCode 与权限${info ? `（${info}）` : ""}。`,
    );
  }
  return classifyText(msg);
}

/** Makes an AmapDiagnosticResult from a JSON object, Error, or string. */
export function classifyAmapDiagnosticError(input: unknown): AmapDiagnosticResult {
  if (input instanceof Error) {
    if (input.name === "AbortError") {
      return classifyText("timeout");
    }
    const extra = input as unknown as Record<string, unknown>;
    if (extra.infocode !== undefined || extra.info !== undefined) {
      return classifyObj({ infocode: extra.infocode, info: extra.info, message: input.message });
    }
    return classifyText(input.message || input.name);
  }
  if (typeof input === "string") {
    return classifyText(input);
  }
  return isPlainObject(input) ? classifyObj(input) : classifyText("");
}

async function readBody(response: Response & { _data?: unknown }): Promise<{ json: unknown; rawText: string }> {
  if (typeof response._data === "string") {
    const rawText = response._data;
    if (!rawText.trim()) {
      return { json: null, rawText };
    }
    try {
      return { json: JSON.parse(rawText) as unknown, rawText };
    } catch {
      return { json: null, rawText };
    }
  }
  if (response._data !== undefined) {
    return { json: response._data, rawText: "" };
  }
  try {
    if (typeof response.text === "function") {
      const rawText = await response.text();
      if (!rawText.trim()) {
        return { json: null, rawText };
      }
      try {
        return { json: JSON.parse(rawText) as unknown, rawText };
      } catch {
        return { json: null, rawText };
      }
    }
    if (typeof response.json === "function") {
      return { json: (await response.json()) as unknown, rawText: "" };
    }
  } catch {
    // Ignore the body read error and use the HTTP status.
  }
  return { json: null, rawText: "" };
}

/** Sends a test request to the AMap style endpoint and makes the result. */
export async function runAmapConnectivityDiagnostic(
  options: RunAmapDiagnosticOptions,
): Promise<AmapDiagnosticResult> {
  const key = (options.amapKey ?? "").trim();
  if (!key) {
    return mkErr("EMPTY_KEY", "EMPTY_KEY", "请先填写高德 Key", "请填写「Web端(JS API)」Key 后再测试。");
  }
  const rawStyle = (options.mapStyle ?? "").trim();
  if (rawStyle && !rawStyle.startsWith(STYLE_PREFIX)) {
    return mkErr("INVALID_STYLE", "INVALID_STYLE", "地图样式格式错误", "样式须以 amap://styles/ 开头。");
  }

  const scode = (options.securityJsCode ?? "").trim();
  const host = (options.serviceHost ?? "").trim();
  const base = host ? host.replace(/\/+$/, "") : DEFAULT_HOST;
  const styleId = rawStyle ? rawStyle.slice(STYLE_PREFIX.length).trim() || "dark" : "dark";
  const endpoint = `${base}/v4/map/styles`;
  const query: Record<string, string> = { key };
  if (scode) {
    query.jscode = scode;
  }
  query.styleid = styleId;

  const fetcher = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetcher !== "function") {
    return mkErr("NETWORK_ERROR", "FETCH_UNAVAILABLE", "不支持网络请求", "当前环境缺少 fetch 接口。", endpoint);
  }

  const timeoutMs =
    typeof options.timeoutMs === "number" && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_TIMEOUT_MS;
  const ctrl = typeof AbortController !== "undefined" ? new AbortController() : null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;

  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      ctrl?.abort();
      reject(new Error("timeout"));
    }, timeoutMs);
  });

  const probe = async (): Promise<AmapDiagnosticResult> => {
    const res = await fetchAmapRaw(endpoint, {
      query,
      referrerPolicy: "no-referrer",
      responseType: "text",
      fetchImpl: fetcher,
      ...(ctrl ? { signal: ctrl.signal } : {}),
    });
    const { json, rawText } = await readBody(res);

    if (isPlainObject(json)) {
      const st = json.status !== undefined ? String(json.status) : undefined;
      const code = json.infocode !== undefined ? String(json.infocode) : undefined;
      if (st === "0" || (code !== undefined && code !== "10000")) {
        return { ...classifyAmapDiagnosticError(json), endpoint };
      }
    }

    if (res.ok) {
      return {
        ok: true,
        code: "10000",
        info: "OK",
        title: "高德 Key 与样式连通正常",
        detail: scode || host ? "Web端 Key 与安全配置响应正常。" : "Key 可连通，建议填写 securityJsCode 以保障样式加载。",
        endpoint,
      };
    }

    if (rawText.trim()) {
      const classified = classifyText(rawText);
      if (classified.code !== "UNKNOWN") {
        return { ...classified, endpoint };
      }
    }

    return mkErr(
      `HTTP_${res.status}`,
      res.statusText || `HTTP_${res.status}`,
      `高德服务返回 HTTP ${res.status}`,
      `返回状态码 ${res.status}，请检查 Key、安全配置或 serviceHost。`,
      endpoint,
    );
  };

  try {
    return await Promise.race([probe(), timeoutPromise]);
  } catch (err) {
    return timedOut
      ? mkErr("TIMEOUT", "TIMEOUT", "高德接口请求超时", `请求超时（>${timeoutMs}ms），请检查网络或 serviceHost。`, endpoint)
      : { ...classifyAmapDiagnosticError(err), endpoint };
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}
