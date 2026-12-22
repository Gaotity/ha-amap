import { createFetch, ofetch, type FetchOptions, type FetchResponse } from "ofetch";

export type AmapResponseType = "json" | "text";

export interface AmapRawRequestOptions<R extends AmapResponseType = "json"> {
  query?: Record<string, string | number | undefined>;
  timeout?: number;
  referrerPolicy?: ReferrerPolicy;
  credentials?: RequestCredentials;
  signal?: AbortSignal;
  responseType?: R;
  fetchImpl?: typeof fetch;
}

/** Sends a no-retry GET request through ofetch and returns the raw response for status checks. */
export function fetchAmapRaw<T = unknown, R extends AmapResponseType = "json">(
  url: string,
  options: AmapRawRequestOptions<R> = {},
): Promise<FetchResponse<T>> {
  const client = options.fetchImpl ? createFetch({ fetch: options.fetchImpl }) : ofetch;
  const reqOptions: FetchOptions<R> = {
    method: "GET",
    retry: 0,
    ignoreResponseError: true,
    ...(options.query ? { query: options.query } : {}),
    ...(options.timeout !== undefined ? { timeout: options.timeout } : {}),
    ...(options.referrerPolicy ? { referrerPolicy: options.referrerPolicy } : {}),
    ...(options.credentials ? { credentials: options.credentials } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.responseType ? { responseType: options.responseType } : {}),
  };
  return client.raw<T, R>(url, reqOptions) as Promise<FetchResponse<T>>;
}
