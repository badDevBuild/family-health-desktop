import { z } from 'zod';

/** 受支持的本机 Agent CLI 渠道标识（与 `cli://<id>` 协议地址一一对应） */
export const v4CliProviderIdSchema = z.enum([
  'codex',
  'antigravity',
  'claude',
  'gemini',
  'qwen',
  'kimi',
  'opencode',
  'iflow',
  'codebuddy'
]);
export type V4CliProviderId = z.infer<typeof v4CliProviderIdSchema>;

/** 模型预设项描述 */
export interface AiModelPreset {
  id: string;
  label: string;
  tagline: string;
  recommended?: boolean;
  vision: boolean;
  maxOutputTokens?: number;
}

/** HTTP API 厂商分类 */
export type AiHttpProviderCategory = 'featured' | 'china' | 'router' | 'local';

/** 标准 HTTP 模型接口协议 */
export type AiHttpProtocol = 'openai_compatible' | 'openai_responses' | 'gemini' | 'anthropic';

/** 内置 HTTP API 厂商预设 */
export interface AiHttpProviderPreset {
  id: string;
  label: string;
  category: AiHttpProviderCategory;
  protocol: AiHttpProtocol;
  baseUrl: string;
  defaultModel: string;
  defaultConcurrency: number;
  recipientLabel: string;
  apiKeyPlaceholder: string;
  requiresApiKey: boolean;
  summary: string;
  models: readonly AiModelPreset[];
}

/** 本机订阅 CLI 厂商分类 */
export type AiCliProviderCategory = 'global' | 'china_oss';

/** 内置本机订阅 CLI 预设 */
export interface AiCliProviderPreset {
  id: V4CliProviderId;
  category: AiCliProviderCategory;
  baseUrl: string;
  label: string;
  recipientLabel: string;
  commandName: string;
  summary: string;
  installHint: string;
  loginHint: string;
  supportsVision: boolean;
  defaultModel: string;
  defaultConcurrency: number;
  suggestedModels: readonly AiModelPreset[];
}

/** 默认推荐厂商与模型（兼顾中文体检单读图精度与使用成本） */
export const DEFAULT_RECOMMENDED_PROVIDER_ID = 'gemini';
export const DEFAULT_RECOMMENDED_MODEL = 'gemini-3.8-flash';

/** 内置多厂商 HTTP API 目录（14 个主流与本地兼容厂商） */
export const AI_HTTP_PROVIDER_PRESETS: readonly AiHttpProviderPreset[] = [
  // featured
  {
    id: 'gemini',
    label: 'Google Gemini API',
    category: 'featured',
    protocol: 'gemini',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    defaultModel: 'gemini-3.8-flash',
    defaultConcurrency: 4,
    recipientLabel: 'Google Gemini API',
    apiKeyPlaceholder: 'AIza...',
    requiresApiKey: true,
    summary: '官方直连，读图与中文体检表格提取均衡省费',
    models: [
      {
        id: 'gemini-3.8-flash',
        label: 'Gemini 3.8 Flash',
        tagline: '默认推荐 · 读图精准且成本极低',
        recommended: true,
        vision: true,
        maxOutputTokens: 32768
      },
      {
        id: 'gemini-3.5-flash-lite',
        label: 'Gemini 3.5 Flash-Lite',
        tagline: '极速轻量 · 大批量整理更省预算',
        vision: true,
        maxOutputTokens: 32768
      },
      {
        id: 'gemini-4-carbon-high',
        label: 'Gemini 4 Carbon',
        tagline: '深度推理 · 适合疑难病历综合分析',
        vision: true,
        maxOutputTokens: 32768
      },
      {
        id: 'gemini-2.5-flash',
        label: 'Gemini 2.5 Flash',
        tagline: '经典兼容（将自动路由至新代 Flash）',
        vision: true,
        maxOutputTokens: 32768
      }
    ]
  },
  {
    id: 'openai',
    label: 'OpenAI API',
    category: 'featured',
    protocol: 'openai_responses',
    baseUrl: 'https://api.openai.com/v1',
    defaultModel: 'gpt-5-mini',
    defaultConcurrency: 4,
    recipientLabel: 'OpenAI API',
    apiKeyPlaceholder: 'sk-...',
    requiresApiKey: true,
    summary: 'Responses 协议官方直连，多模态识别与长表解析稳健',
    models: [
      {
        id: 'gpt-5-mini',
        label: 'GPT-5 Mini',
        tagline: '推荐 · 新代高性价比多模态主力',
        recommended: true,
        vision: true,
        maxOutputTokens: 32768
      },
      {
        id: 'gpt-4.1-mini',
        label: 'GPT-4.1 Mini',
        tagline: '百万上下文长表稳定均衡',
        vision: true,
        maxOutputTokens: 16384
      },
      {
        id: 'gpt-5',
        label: 'GPT-5',
        tagline: '旗舰多模态与深度医学整理',
        vision: true,
        maxOutputTokens: 32768
      },
      {
        id: 'gpt-5.4-mini',
        label: 'GPT-5.4 Mini',
        tagline: '新代增强推理迷你版',
        vision: true,
        maxOutputTokens: 32768
      },
      {
        id: 'gpt-4.1',
        label: 'GPT-4.1',
        tagline: '经典长上下文稳健版',
        vision: true,
        maxOutputTokens: 16384
      },
      {
        id: 'gpt-4o',
        label: 'GPT-4o',
        tagline: '经典多模态兼容版本',
        vision: true,
        maxOutputTokens: 16384
      }
    ]
  },
  {
    id: 'anthropic',
    label: 'Anthropic Claude API',
    category: 'featured',
    protocol: 'anthropic',
    baseUrl: 'https://api.anthropic.com',
    defaultModel: 'claude-sonnet-5-5',
    defaultConcurrency: 3,
    recipientLabel: 'Anthropic Claude API',
    apiKeyPlaceholder: 'sk-ant-...',
    requiresApiKey: true,
    summary: '中文健康解读温和细致，适合复杂检验与综合分析',
    models: [
      {
        id: 'claude-sonnet-5-5',
        label: 'Claude Sonnet 5.5',
        tagline: '推荐 · 细腻中文表达与高精准读图',
        recommended: true,
        vision: true,
        maxOutputTokens: 32768
      },
      {
        id: 'claude-haiku-5-5',
        label: 'Claude Haiku 5.5',
        tagline: '高速轻量 · 成本更可控',
        vision: true,
        maxOutputTokens: 32768
      },
      {
        id: 'claude-opus-5-5',
        label: 'Claude Opus 5.5',
        tagline: '旗舰级复杂长文综合解读',
        vision: true,
        maxOutputTokens: 32768
      },
      {
        id: 'claude-sonnet-4-6',
        label: 'Claude Sonnet 4.6',
        tagline: '4.x 系列平衡兼容版',
        vision: true,
        maxOutputTokens: 32768
      },
      {
        id: 'claude-haiku-4-5',
        label: 'Claude Haiku 4.5',
        tagline: '4.x 轻量高速版',
        vision: true,
        maxOutputTokens: 32768
      }
    ]
  },
  // china
  {
    id: 'qwen',
    label: '阿里云通义千问（百炼）',
    category: 'china',
    protocol: 'openai_compatible',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    defaultModel: 'qwen3.5-plus',
    defaultConcurrency: 3,
    recipientLabel: '阿里云通义千问 API',
    apiKeyPlaceholder: 'sk-...',
    requiresApiKey: true,
    summary: '国内直连低延迟，中文化验单与复杂表格识别出色',
    models: [
      {
        id: 'qwen3.5-plus',
        label: 'Qwen3.5 Plus',
        tagline: '推荐 · 原生多模态百万上下文',
        recommended: true,
        vision: true,
        maxOutputTokens: 32768
      },
      {
        id: 'qwen3-vl-plus',
        label: 'Qwen3 VL Plus',
        tagline: '视觉表格专精 · 中文体检单准确',
        vision: true,
        maxOutputTokens: 8192
      },
      {
        id: 'qwen3-vl-flash',
        label: 'Qwen3 VL Flash',
        tagline: '轻量省费 · 快速批量读图',
        vision: true,
        maxOutputTokens: 8192
      },
      {
        id: 'qwen-vl-max',
        label: 'Qwen VL Max',
        tagline: '经典稳定视觉旗舰',
        vision: true,
        maxOutputTokens: 8192
      }
    ]
  },
  {
    id: 'deepseek',
    label: 'DeepSeek（深度求索）',
    category: 'china',
    protocol: 'openai_compatible',
    baseUrl: 'https://api.deepseek.com/v1',
    defaultModel: 'deepseek-flash',
    defaultConcurrency: 3,
    recipientLabel: 'DeepSeek API',
    apiKeyPlaceholder: 'sk-...',
    requiresApiKey: true,
    summary: '国内高性价比直连，支持原生读图与深度医学推理',
    models: [
      {
        id: 'deepseek-flash',
        label: 'DeepSeek Flash',
        tagline: '推荐 · 支持原生读图与表格提取',
        recommended: true,
        vision: true,
        maxOutputTokens: 32768
      },
      {
        id: 'deepseek-chat',
        label: 'DeepSeek V3/Chat',
        tagline: '纯文本 · 适合做综合分析模型',
        vision: false,
        maxOutputTokens: 8192
      },
      {
        id: 'deepseek-reasoner',
        label: 'DeepSeek R1/Reasoner',
        tagline: '纯文本推理 · 适合综合分析模型',
        vision: false,
        maxOutputTokens: 32768
      }
    ]
  },
  {
    id: 'zhipu',
    label: '智谱 GLM',
    category: 'china',
    protocol: 'openai_compatible',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    defaultModel: 'glm-4.6v',
    defaultConcurrency: 2,
    recipientLabel: '智谱 AI 开放平台',
    apiKeyPlaceholder: '输入智谱 API Key',
    requiresApiKey: true,
    summary: '智谱开放平台直连，GLM 视觉系列适合扫描件读图',
    models: [
      {
        id: 'glm-4.6v',
        label: 'GLM-4.6V',
        tagline: '推荐 · 智谱新代高清读图与推理',
        recommended: true,
        vision: true,
        maxOutputTokens: 16384
      },
      {
        id: 'glm-4.5v',
        label: 'GLM-4.5V',
        tagline: '经典性价比视觉模型',
        vision: true,
        maxOutputTokens: 16384
      },
      {
        id: 'glm-4.6v-flash',
        label: 'GLM-4.6V Flash',
        tagline: '极速低费视觉模型',
        vision: true,
        maxOutputTokens: 16384
      },
      {
        id: 'glm-4v-plus-0111',
        label: 'GLM-4V Plus',
        tagline: '经典兼容视觉版',
        vision: true,
        maxOutputTokens: 8192
      }
    ]
  },
  {
    id: 'moonshot',
    label: '月之暗面 Kimi',
    category: 'china',
    protocol: 'openai_compatible',
    baseUrl: 'https://api.moonshot.cn/v1',
    defaultModel: 'kimi-k2.5',
    defaultConcurrency: 2,
    recipientLabel: 'Moonshot Kimi API',
    apiKeyPlaceholder: 'sk-...',
    requiresApiKey: true,
    summary: '长文档与中文病历理解能力突出，国内直连稳定',
    models: [
      {
        id: 'kimi-k2.5',
        label: 'Kimi K2.5',
        tagline: '推荐 · 原生多模态与长文理解',
        recommended: true,
        vision: true,
        maxOutputTokens: 32768
      },
      {
        id: 'moonshot-v1-32k-vision-preview',
        label: 'Moonshot V1 32K Vision',
        tagline: '经典兼容视觉版',
        vision: true,
        maxOutputTokens: 8192
      }
    ]
  },
  {
    id: 'doubao',
    label: '字节豆包 / 火山方舟',
    category: 'china',
    protocol: 'openai_compatible',
    baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    defaultModel: 'doubao-seed-1-6-vision-250815',
    defaultConcurrency: 2,
    recipientLabel: '火山方舟豆包 API',
    apiKeyPlaceholder: '输入方舟 API Key',
    requiresApiKey: true,
    summary: '火山方舟 OpenAI 兼容接口，支持官方模型 ID 或 ep-xxx 接入点',
    models: [
      {
        id: 'doubao-seed-1-6-vision-250815',
        label: 'Doubao Seed 1.6 Vision',
        tagline: '推荐 · 若用接入点请填 ep-xxx',
        recommended: true,
        vision: true,
        maxOutputTokens: 16384
      },
      {
        id: 'doubao-1-5-vision-pro-32k-250115',
        label: 'Doubao 1.5 Vision Pro',
        tagline: '稳健兼容读图版',
        vision: true,
        maxOutputTokens: 8192
      },
      {
        id: 'doubao-seed-1-6-250615',
        label: 'Doubao Seed 1.6',
        tagline: '通用多模态推理版',
        vision: true,
        maxOutputTokens: 16384
      }
    ]
  },
  {
    id: 'minimax',
    label: 'MiniMax',
    category: 'china',
    protocol: 'openai_compatible',
    baseUrl: 'https://api.minimax.io/v1',
    defaultModel: 'MiniMax-M3.1-Flash',
    defaultConcurrency: 2,
    recipientLabel: 'MiniMax API',
    apiKeyPlaceholder: '输入 MiniMax Key',
    requiresApiKey: true,
    summary: '原生多模态大上下文，适合整本多页体检报告',
    models: [
      {
        id: 'MiniMax-M3.1-Flash',
        label: 'MiniMax M3.1 Flash',
        tagline: '推荐 · 多模态百万上下文轻量版',
        recommended: true,
        vision: true,
        maxOutputTokens: 32768
      },
      {
        id: 'MiniMax-M3',
        label: 'MiniMax M3',
        tagline: '旗舰多模态版',
        vision: true,
        maxOutputTokens: 32768
      }
    ]
  },
  {
    id: 'hunyuan',
    label: '腾讯混元',
    category: 'china',
    protocol: 'openai_compatible',
    baseUrl: 'https://api.hunyuan.cloud.tencent.com/v1',
    defaultModel: 'hunyuan-vision',
    defaultConcurrency: 2,
    recipientLabel: '腾讯混元 API',
    apiKeyPlaceholder: '输入混元 API Key',
    requiresApiKey: true,
    summary: '腾讯云混元兼容接口，适合国内医疗表单与影像报告',
    models: [
      {
        id: 'hunyuan-vision',
        label: 'Hunyuan Vision',
        tagline: '推荐 · 中文化验单多模态识别',
        recommended: true,
        vision: true,
        maxOutputTokens: 8192
      },
      {
        id: 'hunyuan-turbos-vision',
        label: 'Hunyuan TurboS Vision',
        tagline: '高速加强视觉版',
        vision: true,
        maxOutputTokens: 8192
      }
    ]
  },
  {
    id: 'qianfan',
    label: '百度千帆',
    category: 'china',
    protocol: 'openai_compatible',
    baseUrl: 'https://qianfan.baidubce.com/v2',
    defaultModel: 'ernie-4.5-vl-28b-a3b',
    defaultConcurrency: 2,
    recipientLabel: '百度千帆 API',
    apiKeyPlaceholder: 'bce-v3/...',
    requiresApiKey: true,
    summary: '百度智能云千帆 V2 兼容接口，支持文心视觉与开源多模态',
    models: [
      {
        id: 'ernie-4.5-vl-28b-a3b',
        label: 'ERNIE 4.5 VL',
        tagline: '推荐 · 百度多模态高性价比版',
        recommended: true,
        vision: true,
        maxOutputTokens: 8192
      },
      {
        id: 'qwen2.5-vl-72b-instruct',
        label: 'Qwen2.5 VL 72B（千帆）',
        tagline: '开源强视觉兼容版',
        vision: true,
        maxOutputTokens: 8192
      }
    ]
  },
  // router
  {
    id: 'siliconflow',
    label: '硅基流动 SiliconFlow',
    category: 'router',
    protocol: 'openai_compatible',
    baseUrl: 'https://api.siliconflow.cn/v1',
    defaultModel: 'Qwen/Qwen2.5-VL-72B-Instruct',
    defaultConcurrency: 3,
    recipientLabel: '硅基流动 SiliconFlow',
    apiKeyPlaceholder: 'sk-...',
    requiresApiKey: true,
    summary: '国内开源多模态模型聚合平台，按量计费灵活切换',
    models: [
      {
        id: 'Qwen/Qwen2.5-VL-72B-Instruct',
        label: 'Qwen2.5 VL 72B',
        tagline: '推荐 · 高精度开源读图',
        recommended: true,
        vision: true,
        maxOutputTokens: 8192
      },
      {
        id: 'Qwen/Qwen3-VL-32B-Instruct',
        label: 'Qwen3 VL 32B',
        tagline: '新代均衡视觉模型',
        vision: true,
        maxOutputTokens: 8192
      },
      {
        id: 'Pro/Qwen/Qwen2.5-VL-7B-Instruct',
        label: 'Qwen2.5 VL 7B (Pro)',
        tagline: '极低成本极速体验',
        vision: true,
        maxOutputTokens: 8192
      }
    ]
  },
  {
    id: 'openrouter',
    label: 'OpenRouter 聚合',
    category: 'router',
    protocol: 'openai_compatible',
    baseUrl: 'https://openrouter.ai/api/v1',
    defaultModel: 'google/gemini-3.8-flash',
    defaultConcurrency: 4,
    recipientLabel: 'OpenRouter API',
    apiKeyPlaceholder: 'sk-or-v1-...',
    requiresApiKey: true,
    summary: '一把 Key 聚合全球主流多模态模型，随时按需切换',
    models: [
      {
        id: 'google/gemini-3.8-flash',
        label: 'Gemini 3.8 Flash',
        tagline: '推荐 · 聚合极速性价比',
        recommended: true,
        vision: true,
        maxOutputTokens: 32768
      },
      {
        id: 'openai/gpt-5-mini',
        label: 'GPT-5 Mini',
        tagline: 'OpenAI 新代轻量化',
        vision: true,
        maxOutputTokens: 32768
      },
      {
        id: 'anthropic/claude-sonnet-5.5',
        label: 'Claude Sonnet 5.5',
        tagline: 'Anthropic 旗舰均衡',
        vision: true,
        maxOutputTokens: 32768
      },
      {
        id: 'qwen/qwen3.5-plus',
        label: 'Qwen3.5 Plus',
        tagline: '通义新代多模态',
        vision: true,
        maxOutputTokens: 32768
      },
      {
        id: 'deepseek/deepseek-flash',
        label: 'DeepSeek Flash',
        tagline: 'DeepSeek 多模态',
        vision: true,
        maxOutputTokens: 32768
      }
    ]
  },
  // local
  {
    id: 'ollama',
    label: '本地 Ollama / 局域网模型',
    category: 'local',
    protocol: 'openai_compatible',
    baseUrl: 'http://127.0.0.1:11434/v1',
    defaultModel: 'qwen2.5vl:7b',
    defaultConcurrency: 1,
    recipientLabel: '本地 Ollama 模型服务',
    apiKeyPlaceholder: '本地部署无需填写',
    requiresApiKey: false,
    summary: '数据不出本机或家庭局域网，支持 Ollama、LM Studio、vLLM 等兼容服务',
    models: [
      {
        id: 'qwen2.5vl:7b',
        label: 'Qwen2.5-VL 7B',
        tagline: '推荐 · 常见本地读图模型',
        recommended: true,
        vision: true,
        maxOutputTokens: 8192
      },
      {
        id: 'qwen3-vl:8b',
        label: 'Qwen3-VL 8B',
        tagline: '新代本机视觉模型',
        vision: true,
        maxOutputTokens: 8192
      },
      {
        id: 'gemma3:12b',
        label: 'Gemma 3 12B',
        tagline: 'Google 开源多模态',
        vision: true,
        maxOutputTokens: 8192
      }
    ]
  }
] as const;

/** 内置本机订阅 Agent CLI 目录（9 个主流命令行工具） */
export const AI_CLI_PROVIDER_PRESETS: readonly AiCliProviderPreset[] = [
  // global
  {
    id: 'codex',
    category: 'global',
    baseUrl: 'cli://codex',
    label: 'Codex CLI',
    recipientLabel: 'OpenAI Codex CLI (本机订阅)',
    commandName: 'codex',
    summary: '复用本机已登录的 OpenAI Codex 订阅或账号，支持直接读图',
    installHint: 'npm install -g @openai/codex',
    loginHint: '运行 codex login 完成 ChatGPT/API 登录',
    supportsVision: true,
    defaultModel: '',
    defaultConcurrency: 2,
    suggestedModels: [
      {
        id: '',
        label: '跟随本机默认配置',
        tagline: '推荐 · 自动使用 Codex 默认模型',
        recommended: true,
        vision: true
      },
      {
        id: 'gpt-5.4-mini',
        label: 'GPT-5.4 Mini',
        tagline: '新代增强推理迷你版',
        vision: true
      },
      {
        id: 'gpt-5-mini',
        label: 'GPT-5 Mini',
        tagline: '高性价比多模态主力',
        vision: true
      },
      {
        id: 'gpt-6.2-sol',
        label: 'GPT-6.2 Sol',
        tagline: '旗舰深度推理模型',
        vision: true
      }
    ]
  },
  {
    id: 'antigravity',
    category: 'global',
    baseUrl: 'cli://antigravity',
    label: 'Antigravity CLI',
    recipientLabel: 'Google Antigravity CLI (本机订阅)',
    commandName: 'agy',
    summary: '复用本机已登录的 Antigravity 订阅，支持 Gemini 与 Claude 多模态',
    installHint: '安装 Antigravity CLI (agy)',
    loginHint: '确保本机 agy 已登录账号',
    supportsVision: true,
    defaultModel: 'gemini-4-neon-high',
    defaultConcurrency: 2,
    suggestedModels: [
      {
        id: 'gemini-4-neon-high',
        label: 'Gemini 4 Neon High',
        tagline: '推荐 · 读图与表格提取均衡快速',
        recommended: true,
        vision: true
      },
      {
        id: 'gemini-4-hydrogen-high',
        label: 'Gemini 4 Hydrogen High',
        tagline: '强推理 · 适合复杂综合分析',
        vision: true
      },
      {
        id: 'claude-sonnet-5-5-high',
        label: 'Claude Sonnet 5.5 High',
        tagline: '细腻中文健康解读',
        vision: true
      },
      {
        id: '',
        label: '跟随本机默认配置',
        tagline: '不传模型参数，使用 agy 默认配置',
        vision: true
      }
    ]
  },
  {
    id: 'claude',
    category: 'global',
    baseUrl: 'cli://claude',
    label: 'Claude Code CLI',
    recipientLabel: 'Claude Code CLI (本机订阅)',
    commandName: 'claude',
    summary: '复用本机 Claude 订阅登录态，支持多模态报告解读',
    installHint: 'npm install -g @anthropic-ai/claude-code',
    loginHint: '运行 claude auth login 完成订阅登录',
    supportsVision: true,
    defaultModel: '',
    defaultConcurrency: 2,
    suggestedModels: [
      {
        id: '',
        label: '跟随本机默认配置',
        tagline: '推荐 · 使用 Claude Code 默认模型',
        recommended: true,
        vision: true
      },
      {
        id: 'sonnet',
        label: 'Claude Sonnet',
        tagline: '均衡精准主力档位',
        vision: true
      },
      {
        id: 'haiku',
        label: 'Claude Haiku',
        tagline: '高速轻量档位',
        vision: true
      },
      {
        id: 'opus',
        label: 'Claude Opus',
        tagline: '深度推理旗舰档位',
        vision: true
      }
    ]
  },
  {
    id: 'gemini',
    category: 'global',
    baseUrl: 'cli://gemini',
    label: 'Gemini CLI',
    recipientLabel: 'Google Gemini CLI (本机订阅)',
    commandName: 'gemini',
    summary: '复用本机 Google 账号免费或订阅额度，适合直接读图提取',
    installHint: 'npm install -g @google/gemini-cli',
    loginHint: '运行 gemini 并完成 Google 账号登录',
    supportsVision: true,
    defaultModel: '',
    defaultConcurrency: 2,
    suggestedModels: [
      {
        id: '',
        label: '跟随本机默认配置',
        tagline: '推荐 · 自动使用 Gemini CLI 默认模型',
        recommended: true,
        vision: true
      },
      {
        id: 'gemini-3.8-flash',
        label: 'Gemini 3.8 Flash',
        tagline: '精准高性价比主力',
        vision: true
      },
      {
        id: 'gemini-3.5-flash-lite',
        label: 'Gemini 3.5 Flash-Lite',
        tagline: '轻量极速档位',
        vision: true
      }
    ]
  },
  // china_oss
  {
    id: 'qwen',
    category: 'china_oss',
    baseUrl: 'cli://qwen',
    label: 'Qwen Code CLI',
    recipientLabel: 'Qwen Code CLI (本机订阅)',
    commandName: 'qwen',
    summary: '复用本机 Qwen Code 登录态，国内访问稳定流畅',
    installHint: 'npm install -g @qwen-code/qwen-code',
    loginHint: '运行 qwen 完成通义 QAuth 或 API 登录',
    supportsVision: true,
    defaultModel: '',
    defaultConcurrency: 2,
    suggestedModels: [
      {
        id: '',
        label: '跟随本机默认配置',
        tagline: '推荐 · 使用 Qwen Code 默认模型',
        recommended: true,
        vision: true
      },
      {
        id: 'qwen3.5-plus',
        label: 'Qwen3.5 Plus',
        tagline: '原生多模态百万上下文',
        vision: true
      },
      {
        id: 'qwen3-vl-plus',
        label: 'Qwen3 VL Plus',
        tagline: '视觉表格识别专精',
        vision: true
      }
    ]
  },
  {
    id: 'kimi',
    category: 'china_oss',
    baseUrl: 'cli://kimi',
    label: 'Kimi CLI',
    recipientLabel: 'Kimi CLI (本机订阅)',
    commandName: 'kimi',
    summary: '复用本机 Kimi CLI 账号，擅长中文体检单与长病历梳理',
    installHint: '安装 kimi-cli',
    loginHint: '运行 kimi /login 完成登录',
    supportsVision: true,
    defaultModel: '',
    defaultConcurrency: 2,
    suggestedModels: [
      {
        id: '',
        label: '跟随本机默认配置',
        tagline: '推荐 · 使用 Kimi CLI 默认模型',
        recommended: true,
        vision: true
      },
      {
        id: 'kimi-k2.5',
        label: 'Kimi K2.5',
        tagline: '原生多模态与长文理解',
        vision: true
      }
    ]
  },
  {
    id: 'opencode',
    category: 'china_oss',
    baseUrl: 'cli://opencode',
    label: 'OpenCode CLI',
    recipientLabel: 'OpenCode CLI (本机订阅)',
    commandName: 'opencode',
    summary: '开源多模型 CLI，复用你在 OpenCode 中已配置好的供应商',
    installHint: '安装 opencode',
    loginHint: '运行 opencode auth login 配置已有模型',
    supportsVision: true,
    defaultModel: '',
    defaultConcurrency: 2,
    suggestedModels: [
      {
        id: '',
        label: '跟随本机默认配置',
        tagline: '推荐 · 使用 OpenCode 默认配置模型',
        recommended: true,
        vision: true
      }
    ]
  },
  {
    id: 'iflow',
    category: 'china_oss',
    baseUrl: 'cli://iflow',
    label: 'iFlow CLI',
    recipientLabel: '心流 iFlow CLI (本机订阅)',
    commandName: 'iflow',
    summary: '复用本机心流 iFlow CLI 登录态，国内开箱即用',
    installHint: 'npm install -g @iflow-ai/iflow-cli',
    loginHint: '运行 iflow 完成心流账号登录',
    supportsVision: true,
    defaultModel: '',
    defaultConcurrency: 2,
    suggestedModels: [
      {
        id: '',
        label: '跟随本机默认配置',
        tagline: '推荐 · 使用 iFlow 默认模型',
        recommended: true,
        vision: true
      }
    ]
  },
  {
    id: 'codebuddy',
    category: 'china_oss',
    baseUrl: 'cli://codebuddy',
    label: 'CodeBuddy CLI',
    recipientLabel: '腾讯云 CodeBuddy CLI (本机订阅)',
    commandName: 'codebuddy',
    summary: '复用本机腾讯云 CodeBuddy CLI 登录态，国内访问稳定',
    installHint: 'npm install -g @tencent-ai/codebuddy-code',
    loginHint: '运行 codebuddy 完成登录',
    supportsVision: true,
    defaultModel: '',
    defaultConcurrency: 2,
    suggestedModels: [
      {
        id: '',
        label: '跟随本机默认配置',
        tagline: '推荐 · 使用 CodeBuddy 默认模型',
        recommended: true,
        vision: true
      }
    ]
  }
] as const;

const HTTP_PROVIDER_BY_ID = new Map<string, AiHttpProviderPreset>(
  AI_HTTP_PROVIDER_PRESETS.map((preset) => [preset.id, preset])
);

const CLI_PROVIDER_BY_ID = new Map<V4CliProviderId, AiCliProviderPreset>(
  AI_CLI_PROVIDER_PRESETS.map((preset) => [preset.id, preset])
);

/** 内置模型目录的视觉能力索引（小写精确匹配，保证与目录定义完全一致） */
const CATALOG_MODEL_VISION_MAP = new Map<string, boolean>();
for (const preset of AI_HTTP_PROVIDER_PRESETS) {
  for (const model of preset.models) {
    const lowerId = model.id.toLowerCase();
    CATALOG_MODEL_VISION_MAP.set(lowerId, model.vision);
    if (lowerId.includes('/')) {
      const shortName = lowerId.slice(lowerId.lastIndexOf('/') + 1);
      if (!CATALOG_MODEL_VISION_MAP.has(shortName)) {
        CATALOG_MODEL_VISION_MAP.set(shortName, model.vision);
      }
    }
  }
}

/** 厂商域名与国际版/区域别名映射规则 */
const HTTP_HOST_ALIAS_RULES: ReadonlyArray<{
  presetId: string;
  hosts?: readonly string[];
  hostPatterns?: readonly RegExp[];
}> = [
  { presetId: 'gemini', hosts: ['generativelanguage.googleapis.com'] },
  { presetId: 'openai', hosts: ['api.openai.com'] },
  { presetId: 'anthropic', hosts: ['api.anthropic.com'] },
  {
    presetId: 'qwen',
    hosts: [
      'dashscope.aliyuncs.com',
      'dashscope-intl.aliyuncs.com',
      'dashscope-us.aliyuncs.com'
    ],
    hostPatterns: [/^dashscope(?:-[a-z0-9-]+)?\.aliyuncs\.com$/]
  },
  { presetId: 'deepseek', hosts: ['api.deepseek.com'] },
  { presetId: 'zhipu', hosts: ['open.bigmodel.cn', 'api.z.ai', 'open.z.ai'] },
  { presetId: 'moonshot', hosts: ['api.moonshot.cn', 'api.moonshot.ai'] },
  {
    presetId: 'doubao',
    hosts: ['ark.cn-beijing.volces.com'],
    hostPatterns: [
      /^ark\.[a-z0-9-]+\.volces\.com$/,
      /^ark\.[a-z0-9-]+\.bytepluses\.com$/
    ]
  },
  {
    presetId: 'minimax',
    hosts: ['api.minimax.io', 'api.minimaxi.com', 'api.minimax.chat']
  },
  { presetId: 'hunyuan', hosts: ['api.hunyuan.cloud.tencent.com'] },
  { presetId: 'qianfan', hosts: ['qianfan.baidubce.com', 'aip.baidubce.com'] },
  { presetId: 'siliconflow', hosts: ['api.siliconflow.cn', 'api.siliconflow.com'] },
  { presetId: 'openrouter', hosts: ['openrouter.ai', 'api.openrouter.ai'] }
];

const VISION_OVERRIDE_RE = /(?:^|[-_.:/])(?:vl|vision|omni)(?:$|[-_.:/\d])/i;

const KNOWN_TEXT_ONLY_MODEL_PATTERNS: readonly RegExp[] = [
  // DeepSeek 纯文本系列（排除 deepseek-flash 与 deepseek-vl*）
  /^deepseek-(?:chat|reasoner|coder)(?:$|-)/,
  /^deepseek-(?:v2(?:\.5)?|v3|r1)(?:$|-)/,
  // 智谱 GLM-4 纯文本系列（排除 glm-4v / glm-4.5v / glm-4.6v）
  /^glm-3-turbo(?:$|-)/,
  /^glm-4(?:-(?:air|airx|flash|flashx|plus|long|0520|alltools)|\.5(?:-(?:air|flash|x))?)(?:$|-)/,
  // 通义千问非 VL 纯文本系列（排除 qwen3.5-plus 等原生多模态）
  /^qwen-(?:turbo|plus|max|long|coder|math)(?:$|-)/,
  /^qwen(?:1\.5|2|2\.5|3)-(?:turbo|plus|max|long|coder|math|qwq|0\.5b|1\.5b|3b|7b|14b|32b|72b|235b)(?:$|-)/,
  /^qwq(?:$|-)/,
  // 百度文心纯文本系列（排除 ernie-*-vl*）
  /^ernie-(?:3\.5|4(?:\.0|\.5)?|x1|speed|lite|tiny)(?:$|-)/,
  // Moonshot V1 纯文本系列（排除 *-vision-*）
  /^moonshot-v1-(?:8k|32k|128k)(?:$|-)/,
  // 腾讯混元纯文本系列（排除 *-vision）
  /^hunyuan-(?:turbo|turbos|lite|pro|standard)(?:$|-)/
];

function isLocalPrivateHost(host: string): boolean {
  const normalized = host.toLowerCase();
  return (
    normalized === '127.0.0.1'
    || normalized === 'localhost'
    || normalized === '::1'
    || normalized === '[::1]'
    || normalized.endsWith('.local')
    || normalized.startsWith('10.')
    || normalized.startsWith('192.168.')
    || /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(normalized)
    || /^172\.(1[6-9]|2\d|3[01])\./.test(normalized)
  );
}

/** 从 `cli://<id>` 解析并校验本机 Agent CLI 渠道标识 */
export function parseCliProviderFromBaseUrl(baseUrl: string): V4CliProviderId | null {
  const trimmed = baseUrl.trim();
  if (!/^cli:\/\//i.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'cli:') return null;
    const candidate = (parsed.hostname || parsed.pathname.replace(/^\/+/, '').split('/')[0] || '')
      .trim()
      .toLowerCase();
    const result = v4CliProviderIdSchema.safeParse(candidate);
    return result.success ? result.data : null;
  } catch {
    return null;
  }
}

/** 按 CLI ID 或 `cli://<id>` 地址查找内置本机 CLI 预设 */
export function findCliProviderPreset(idOrUrl: string): AiCliProviderPreset | null {
  const trimmed = idOrUrl.trim();
  if (!trimmed) return null;
  const fromUrl = parseCliProviderFromBaseUrl(trimmed);
  if (fromUrl) {
    return CLI_PROVIDER_BY_ID.get(fromUrl) ?? null;
  }
  const direct = v4CliProviderIdSchema.safeParse(trimmed.toLowerCase());
  return direct.success ? (CLI_PROVIDER_BY_ID.get(direct.data) ?? null) : null;
}

/** 按协议与接口地址查找内置 HTTP 厂商预设（支持国际版域名与区域别名） */
export function findHttpProviderPreset(protocol: string, baseUrl: string): AiHttpProviderPreset | null {
  const trimmed = baseUrl.trim();
  if (!trimmed || protocol === 'cli_agent' || /^cli:\/\//i.test(trimmed)) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  const port = parsed.port;

  // 本地或局域网 Ollama 默认端口 11434
  if (port === '11434' && (isLocalPrivateHost(host) || host === 'ollama')) {
    return HTTP_PROVIDER_BY_ID.get('ollama') ?? null;
  }

  const matchedPresets: AiHttpProviderPreset[] = [];
  for (const rule of HTTP_HOST_ALIAS_RULES) {
    const hostMatched =
      Boolean(rule.hosts?.includes(host))
      || Boolean(rule.hostPatterns?.some((re) => re.test(host)));
    if (!hostMatched) continue;
    const preset = HTTP_PROVIDER_BY_ID.get(rule.presetId);
    if (preset) matchedPresets.push(preset);
  }

  if (matchedPresets.length === 0) {
    return null;
  }
  return matchedPresets.find((preset) => preset.protocol === protocol) ?? matchedPresets[0] ?? null;
}

/** 判断模型名是否为已知纯文本模型（用于提醒用户读图提取需选用支持视觉的模型） */
export function isKnownTextOnlyModel(model: string): boolean {
  const raw = model.trim().toLowerCase();
  if (!raw) return false;
  const normalized = raw.includes('/') ? raw.slice(raw.lastIndexOf('/') + 1) : raw;

  const catalogVision = CATALOG_MODEL_VISION_MAP.get(raw) ?? CATALOG_MODEL_VISION_MAP.get(normalized);
  if (catalogVision !== undefined) {
    return !catalogVision;
  }

  if (VISION_OVERRIDE_RE.test(normalized)) {
    return false;
  }
  return KNOWN_TEXT_ONLY_MODEL_PATTERNS.some((re) => re.test(normalized));
}

/** 根据协议、接口地址或自定义标签推导用于隐私告知与界面展示的服务提供方名称 */
export function inferProviderRecipientLabel(protocol: string, baseUrl: string, custom?: string): string {
  if (custom?.trim()) return custom.trim();
  const trimmed = baseUrl.trim();

  if (protocol === 'cli_agent' || /^cli:\/\//i.test(trimmed)) {
    const cliPreset = findCliProviderPreset(trimmed);
    return cliPreset ? cliPreset.recipientLabel : '本机 Agent CLI';
  }

  const httpPreset = findHttpProviderPreset(protocol, trimmed);
  if (httpPreset) {
    return httpPreset.recipientLabel;
  }

  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase();
    if (isLocalPrivateHost(host)) {
      return `本机/局域网模型 (${host})`;
    }
    if (host) {
      return host;
    }
  } catch {
    // 非法 URL 回退到按协议推导的默认标签
  }

  if (protocol === 'gemini') return 'Google Gemini API';
  if (protocol === 'openai_responses') return 'OpenAI API';
  if (protocol === 'anthropic') return 'Anthropic Claude API';
  if (protocol === 'cli_agent') return '本机 Agent CLI';
  return '自定义模型接口';
}
