import type OSS from "ali-oss";

type OssClientClass = new (options: {
  accessKeyId: string;
  accessKeySecret: string;
  bucket: string;
  region: string;
  secure: boolean;
}) => OSS;
type OssModule = { default: OssClientClass };

let clientPromise: Promise<OSS> | null = null;
let modulePromise: Promise<OssModule> | null = null;

export function preloadOssSdk(): void {
  if (!modulePromise) {
    modulePromise = import("ali-oss") as unknown as Promise<OssModule>;
    modulePromise.catch(() => {});
  }
}

async function loadOssModule(): Promise<OssModule> {
  preloadOssSdk();
  const pending = modulePromise;
  if (!pending) throw new Error("OSS 模块加载失败");
  try {
    return await pending;
  } catch {
    modulePromise = null;
    preloadOssSdk();
    const retried = modulePromise;
    if (!retried) throw new Error("OSS 模块加载失败");
    return await retried;
  }
}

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
  clientPromise = loadOssModule().then(({ default: OSSClient }) => new OSSClient({
    accessKeyId: VITE_OSS_AK,
    accessKeySecret: VITE_OSS_SK,
    bucket: VITE_OSS_BUCKET,
    region: VITE_OSS_REGION,
    secure: true,
  })).catch((reason) => {
    clientPromise = null;
    throw reason;
  });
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
