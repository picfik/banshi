import type OSS from "ali-oss";

let clientPromise: Promise<OSS> | null = null;

export async function getOssClient(): Promise<OSS> {
  if (clientPromise) return clientPromise;
  const { VITE_OSS_AK, VITE_OSS_SK, VITE_OSS_BUCKET, VITE_OSS_REGION } = import.meta.env;
  const missing = [
    ["VITE_OSS_AK", VITE_OSS_AK],
    ["VITE_OSS_SK", VITE_OSS_SK],
    ["VITE_OSS_BUCKET", VITE_OSS_BUCKET],
    ["VITE_OSS_REGION", VITE_OSS_REGION],
  ].filter(([, value]) => !value).map(([name]) => name);
  if (missing.length) {
    throw new Error(`OSS 配置缺失：${missing.join(", ")}`);
  }
  clientPromise = import("ali-oss").then(({ default: OSSClient }) => new OSSClient({
    accessKeyId: VITE_OSS_AK,
    accessKeySecret: VITE_OSS_SK,
    bucket: VITE_OSS_BUCKET,
    region: VITE_OSS_REGION,
    secure: true,
  }));
  return clientPromise;
}

export function getObjectKey(key: string): string {
  const prefix = import.meta.env.VITE_OSS_PREFIX?.replace(/^\/+|\/+$/g, "") || "casework";
  return `${prefix}/${key.replace(/^\/+/, "")}`;
}

export async function signOssObject(
  key: string,
  options: { inline?: boolean; filename?: string } = {},
): Promise<string> {
  const response: Record<string, string> = {};
  if (options.filename) {
    response["content-disposition"] = `${options.inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(options.filename)}`;
  } else if (options.inline) {
    response["content-disposition"] = "inline";
  }
  return (await getOssClient()).signatureUrl(key, {
    expires: 3600,
    ...(Object.keys(response).length > 0 ? { response } : {}),
  });
}
