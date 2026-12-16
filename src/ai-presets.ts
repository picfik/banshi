export type AiProvider = "aliyun" | "tencent";

export type AiPreferences = {
  provider: AiProvider;
  apiKey: string;
  model: string;
};

export type ChatTurn = { role: "user" | "assistant"; content: string };

export const aiProviders: Record<AiProvider, { label: string; model: string; endpoint: string }> = {
  aliyun: {
    label: "阿里云百炼",
    model: "qwen-plus",
    endpoint: "https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions",
  },
  tencent: {
    label: "腾讯混元",
    model: "hunyuan-turbos-latest",
    endpoint: "https://api.hunyuan.cloud.tencent.com/v1/chat/completions",
  },
};

export function getDefaultAiPreferences(provider: AiProvider = "aliyun"): AiPreferences {
  return { provider, apiKey: "", model: aiProviders[provider].model };
}
