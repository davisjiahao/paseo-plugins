// 自动生成自 CC Switch v4.0.47 (95d4ce7bfdd1814b239ec8961d6dd29cc69e4945) 公开配置事实；仅含静态公开字段，不含凭据、脚本或推广链接
import type { ProviderPresetCatalog } from "./provider-presets";

export const PROVIDER_PRESET_CATALOG_DATA: ProviderPresetCatalog = {
  "schemaVersion": 1,
  "tag": "v4.0.47",
  "commit": "95d4ce7bfdd1814b239ec8961d6dd29cc69e4945",
  "providers": [
    {
      "id": "88api",
      "name": "88API",
      "aliases": [
        "88api.ai",
        "api.88api.ai"
      ],
      "tags": [
        "aggregator"
      ],
      "variants": [
        {
          "id": "88api--v1",
          "label": "Anthropic Messages",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.88api.ai",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "claude-opus-5-5",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L659-L677",
            "piProviderPresets.ts#L855-L871",
            "hermesProviderPresets.ts#L847-L865",
            "openclawProviderPresets.ts#L1774-L1806"
          ]
        },
        {
          "id": "88api--v2",
          "label": "Anthropic Bearer",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.88api.ai",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "sourceRefs": [
            "claudeProviderPresets.ts#L633-L648"
          ]
        },
        {
          "id": "88api--v3",
          "label": "OpenAI Responses · 完整根",
          "protocol": "openai_responses",
          "baseUrl": "https://api.88api.ai/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "gpt-6.1-sol",
          "sourceRefs": [
            "codexProviderPresets.ts#L1029-L1044"
          ]
        },
        {
          "id": "88api--v4",
          "label": "Gemini",
          "protocol": "gemini",
          "baseUrl": "https://api.88api.ai",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "gemini-3.8-flash",
          "sourceRefs": [
            "geminiProviderPresets.ts#L454-L473"
          ]
        },
        {
          "id": "88api--v5",
          "label": "Anthropic Messages · 完整根",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.88api.ai/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "opencodeProviderPresets.ts#L1504-L1529"
          ]
        },
        {
          "id": "88api--v6",
          "label": "OpenAI Responses · 完整根 · grok-4.7",
          "protocol": "openai_responses",
          "baseUrl": "https://api.88api.ai/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "grok-4.7",
          "sourceRefs": [
            "grokBuildProviderPresets.ts#L341-L353"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "9527code",
      "name": "9527CODE",
      "aliases": [
        "9527.codes"
      ],
      "tags": [
        "aggregator"
      ],
      "variants": [
        {
          "id": "9527code--v1",
          "label": "Anthropic Messages",
          "protocol": "anthropic_messages",
          "baseUrl": "https://9527.codes",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "claude-opus-5-5",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L696-L713",
            "piProviderPresets.ts#L889-L905",
            "hermesProviderPresets.ts#L885-L903",
            "openclawProviderPresets.ts#L1840-L1872"
          ]
        },
        {
          "id": "9527code--v2",
          "label": "Anthropic Bearer",
          "protocol": "anthropic_messages",
          "baseUrl": "https://9527.codes",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "sourceRefs": [
            "claudeProviderPresets.ts#L669-L688"
          ]
        },
        {
          "id": "9527code--v3",
          "label": "OpenAI Responses · 完整根",
          "protocol": "openai_responses",
          "baseUrl": "https://9527.codes/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "gpt-6.1-sol",
          "sourceRefs": [
            "codexProviderPresets.ts#L1071-L1090"
          ]
        },
        {
          "id": "9527code--v4",
          "label": "Gemini",
          "protocol": "gemini",
          "baseUrl": "https://9527.codes",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "gemini-3.8-flash",
          "sourceRefs": [
            "geminiProviderPresets.ts#L498-L521"
          ]
        },
        {
          "id": "9527code--v5",
          "label": "Anthropic Messages · 完整根",
          "protocol": "anthropic_messages",
          "baseUrl": "https://9527.codes/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "opencodeProviderPresets.ts#L1556-L1581"
          ]
        },
        {
          "id": "9527code--v6",
          "label": "OpenAI Responses · 完整根 · grok-4.7",
          "protocol": "openai_responses",
          "baseUrl": "https://9527.codes/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "grok-4.7",
          "sourceRefs": [
            "grokBuildProviderPresets.ts#L371-L386"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "a6api",
      "name": "A6API",
      "aliases": [
        "www.a6api.vip",
        "api.a6api.vip"
      ],
      "tags": [
        "aggregator"
      ],
      "variants": [
        {
          "id": "a6api--v1",
          "label": "Anthropic Messages",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.a6api.vip",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L914-L926"
          ]
        },
        {
          "id": "a6api--v2",
          "label": "Anthropic Bearer",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.a6api.vip",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "sourceRefs": [
            "claudeProviderPresets.ts#L910-L924"
          ]
        },
        {
          "id": "a6api--v3",
          "label": "OpenAI Responses · 完整根",
          "protocol": "openai_responses",
          "baseUrl": "https://api.a6api.vip/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "gpt-6.1-sol",
          "sourceRefs": [
            "codexProviderPresets.ts#L1393-L1408"
          ]
        },
        {
          "id": "a6api--v4",
          "label": "OpenAI Chat · 完整根",
          "protocol": "openai_chat",
          "baseUrl": "https://api.a6api.vip/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "gpt-6.1-sol",
          "sourceRefs": [
            "piProviderPresets.ts#L1102-L1118",
            "hermesProviderPresets.ts#L1211-L1229",
            "openclawProviderPresets.ts#L2337-L2366",
            "opencodeProviderPresets.ts#L1886-L1911"
          ]
        },
        {
          "id": "a6api--v5",
          "label": "Gemini",
          "protocol": "gemini",
          "baseUrl": "https://api.a6api.vip",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "gemini-3.8-flash",
          "sourceRefs": [
            "geminiProviderPresets.ts#L561-L578"
          ]
        },
        {
          "id": "a6api--v6",
          "label": "OpenAI Responses · 完整根 · grok-4.7",
          "protocol": "openai_responses",
          "baseUrl": "https://api.a6api.vip/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "grok-4.7",
          "sourceRefs": [
            "grokBuildProviderPresets.ts#L421-L432"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "aicodemirror",
      "name": "AICodeMirror",
      "aliases": [
        "www.aicodemirror.ai",
        "api.aicodemirror.ai"
      ],
      "tags": [
        "third_party"
      ],
      "variants": [
        {
          "id": "aicodemirror--v1",
          "label": "Anthropic Messages",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.aicodemirror.ai/api/claudecode",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "claude-opus-5-5",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L310-L324",
            "piProviderPresets.ts#L467-L484",
            "hermesProviderPresets.ts#L408-L439",
            "openclawProviderPresets.ts#L882-L914",
            "opencodeProviderPresets.ts#L878-L904"
          ]
        },
        {
          "id": "aicodemirror--v2",
          "label": "Anthropic Bearer",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.aicodemirror.ai/api/claudecode",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "sourceRefs": [
            "claudeProviderPresets.ts#L253-L269"
          ]
        },
        {
          "id": "aicodemirror--v3",
          "label": "OpenAI Responses · 完整根",
          "protocol": "openai_responses",
          "baseUrl": "https://api.aicodemirror.ai/api/codex/backend-api/codex",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "gpt-6.1-sol",
          "sourceRefs": [
            "codexProviderPresets.ts#L552-L569"
          ]
        },
        {
          "id": "aicodemirror--v4",
          "label": "Gemini",
          "protocol": "gemini",
          "baseUrl": "https://api.aicodemirror.ai/api/gemini",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "gemini-3.8-flash",
          "sourceRefs": [
            "geminiProviderPresets.ts#L100-L119"
          ]
        },
        {
          "id": "aicodemirror--v5",
          "label": "OpenAI Responses · 完整根 · grok-4.7",
          "protocol": "openai_responses",
          "baseUrl": "https://api.aicodemirror.ai/api/codex/backend-api/codex",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "grok-4.7",
          "sourceRefs": [
            "grokBuildProviderPresets.ts#L117-L133"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "aicodewith",
      "name": "AICodeWith",
      "aliases": [
        "aicodewith.ai",
        "api.aicodewith.ai"
      ],
      "tags": [
        "aggregator"
      ],
      "variants": [
        {
          "id": "aicodewith--v1",
          "label": "Anthropic Messages",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.aicodewith.ai",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L2478-L2497"
          ]
        },
        {
          "id": "aicodewith--v2",
          "label": "Anthropic Bearer",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.aicodewith.ai",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "sourceRefs": [
            "claudeProviderPresets.ts#L3067-L3081"
          ]
        },
        {
          "id": "aicodewith--v3",
          "label": "OpenAI Responses · 完整根",
          "protocol": "openai_responses",
          "baseUrl": "https://api.aicodewith.ai/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "gpt-6.1-sol",
          "sourceRefs": [
            "codexProviderPresets.ts#L4807-L4822",
            "piProviderPresets.ts#L2687-L2702",
            "hermesProviderPresets.ts#L3468-L3485",
            "openclawProviderPresets.ts#L6320-L6346"
          ]
        },
        {
          "id": "aicodewith--v4",
          "label": "Gemini",
          "protocol": "gemini",
          "baseUrl": "https://api.aicodewith.ai/gemini_cli",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "gemini-4-argon",
          "sourceRefs": [
            "geminiProviderPresets.ts#L996-L1013"
          ]
        },
        {
          "id": "aicodewith--v5",
          "label": "Anthropic Messages · 完整根",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.aicodewith.ai/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "opencodeProviderPresets.ts#L4290-L4328"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "aicoding",
      "name": "AICoding",
      "aliases": [
        "aicoding.inc",
        "api.aicoding.inc"
      ],
      "tags": [
        "third_party"
      ],
      "variants": [
        {
          "id": "aicoding--v1",
          "label": "Anthropic Messages",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.aicoding.inc",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "claude-opus-5-5",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L592-L606",
            "piProviderPresets.ts#L785-L802",
            "hermesProviderPresets.ts#L761-L780",
            "openclawProviderPresets.ts#L1550-L1582",
            "opencodeProviderPresets.ts#L1379-L1405"
          ]
        },
        {
          "id": "aicoding--v2",
          "label": "Anthropic Bearer",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.aicoding.inc",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "sourceRefs": [
            "claudeProviderPresets.ts#L563-L579"
          ]
        },
        {
          "id": "aicoding--v3",
          "label": "OpenAI Responses",
          "protocol": "openai_responses",
          "baseUrl": "https://api.aicoding.inc",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "gpt-6.1-sol",
          "sourceRefs": [
            "codexProviderPresets.ts#L964-L979"
          ]
        },
        {
          "id": "aicoding--v4",
          "label": "Gemini",
          "protocol": "gemini",
          "baseUrl": "https://api.aicoding.inc",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "gemini-3.8-flash",
          "sourceRefs": [
            "geminiProviderPresets.ts#L394-L413"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "aicoming",
      "name": "AIComing",
      "aliases": [
        "aicoming.top",
        "api.aicoming.top"
      ],
      "tags": [
        "aggregator"
      ],
      "variants": [
        {
          "id": "aicoming--v1",
          "label": "Anthropic Messages",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.aicoming.top",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "claude-opus-5-5",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L2646-L2661",
            "piProviderPresets.ts#L3296-L3310",
            "hermesProviderPresets.ts#L3609-L3625",
            "openclawProviderPresets.ts#L6660-L6690"
          ]
        },
        {
          "id": "aicoming--v2",
          "label": "Anthropic Bearer",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.aicoming.top",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "sourceRefs": [
            "claudeProviderPresets.ts#L3249-L3261"
          ]
        },
        {
          "id": "aicoming--v3",
          "label": "OpenAI Responses · 完整根",
          "protocol": "openai_responses",
          "baseUrl": "https://api.aicoming.top/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "gpt-6.1-sol",
          "sourceRefs": [
            "codexProviderPresets.ts#L5082-L5094"
          ]
        },
        {
          "id": "aicoming--v4",
          "label": "Gemini",
          "protocol": "gemini",
          "baseUrl": "https://api.aicoming.top",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "gemini-4-argon",
          "sourceRefs": [
            "geminiProviderPresets.ts#L1110-L1125"
          ]
        },
        {
          "id": "aicoming--v5",
          "label": "Anthropic Messages · 完整根",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.aicoming.top/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "opencodeProviderPresets.ts#L4572-L4595"
          ]
        },
        {
          "id": "aicoming--v6",
          "label": "OpenAI Responses · 完整根 · grok-4.7",
          "protocol": "openai_responses",
          "baseUrl": "https://api.aicoming.top/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "grok-4.7",
          "sourceRefs": [
            "grokBuildProviderPresets.ts#L815-L823"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "aigocode",
      "name": "AIGoCode",
      "aliases": [
        "aigocode.net",
        "api.aigocode.dev"
      ],
      "tags": [
        "third_party"
      ],
      "variants": [
        {
          "id": "aigocode--v1",
          "label": "Anthropic Messages",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.aigocode.dev",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "claude-opus-5-5",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L559-L576",
            "piProviderPresets.ts#L742-L759",
            "hermesProviderPresets.ts#L712-L731",
            "openclawProviderPresets.ts#L1424-L1456",
            "opencodeProviderPresets.ts#L1291-L1326"
          ]
        },
        {
          "id": "aigocode--v2",
          "label": "Anthropic Bearer",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.aigocode.dev",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "sourceRefs": [
            "claudeProviderPresets.ts#L525-L545"
          ]
        },
        {
          "id": "aigocode--v3",
          "label": "OpenAI Responses",
          "protocol": "openai_responses",
          "baseUrl": "https://api.aigocode.dev",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "gpt-6.1-sol",
          "sourceRefs": [
            "codexProviderPresets.ts#L924-L943"
          ]
        },
        {
          "id": "aigocode--v4",
          "label": "Gemini",
          "protocol": "gemini",
          "baseUrl": "https://api.aigocode.dev",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "gemini-3.8-flash",
          "sourceRefs": [
            "geminiProviderPresets.ts#L348-L370"
          ]
        },
        {
          "id": "aigocode--v5",
          "label": "OpenAI Responses · grok-4.7",
          "protocol": "openai_responses",
          "baseUrl": "https://api.aigocode.dev",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "grok-4.7",
          "sourceRefs": [
            "grokBuildProviderPresets.ts#L294-L309"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "aihubmix",
      "name": "AiHubMix",
      "aliases": [
        "aihubmix.com"
      ],
      "tags": [
        "aggregator"
      ],
      "variants": [
        {
          "id": "aihubmix--v1",
          "label": "Anthropic Messages",
          "protocol": "anthropic_messages",
          "baseUrl": "https://aihubmix.com",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L1872-L1885",
            "claudeProviderPresets.ts#L2057-L2074",
            "piProviderPresets.ts#L1942-L1966",
            "openclawProviderPresets.ts#L4480-L4547"
          ]
        },
        {
          "id": "aihubmix--v2",
          "label": "OpenAI Responses · 完整根",
          "protocol": "openai_responses",
          "baseUrl": "https://aihubmix.com/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "gpt-6.1-sol",
          "sourceRefs": [
            "codexProviderPresets.ts#L4650-L4666"
          ]
        },
        {
          "id": "aihubmix--v3",
          "label": "OpenAI Chat · 完整根",
          "protocol": "openai_chat",
          "baseUrl": "https://aihubmix.com/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "gpt-6.1-sol",
          "sourceRefs": [
            "hermesProviderPresets.ts#L2453-L2470"
          ]
        },
        {
          "id": "aihubmix--v4",
          "label": "Anthropic Messages · 完整根",
          "protocol": "anthropic_messages",
          "baseUrl": "https://aihubmix.com/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "opencodeProviderPresets.ts#L3672-L3696"
          ]
        },
        {
          "id": "aihubmix--v5",
          "label": "OpenAI Responses · 完整根 · grok-4.7",
          "protocol": "openai_responses",
          "baseUrl": "https://aihubmix.com/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "grok-4.7",
          "sourceRefs": [
            "grokBuildProviderPresets.ts#L650-L662"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "alltokens",
      "name": "AllTokens",
      "aliases": [
        "AllTokens SI",
        "alltokens.cc",
        "alltokens.si"
      ],
      "tags": [
        "aggregator"
      ],
      "variants": [
        {
          "id": "alltokens--v1",
          "label": "Anthropic Messages",
          "protocol": "anthropic_messages",
          "baseUrl": "https://alltokens.cc",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L1109-L1124"
          ]
        },
        {
          "id": "alltokens--v2",
          "label": "Anthropic Bearer",
          "protocol": "anthropic_messages",
          "baseUrl": "https://alltokens.cc",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "sourceRefs": [
            "claudeProviderPresets.ts#L1125-L1141"
          ]
        },
        {
          "id": "alltokens--v3",
          "label": "Anthropic Messages",
          "protocol": "anthropic_messages",
          "baseUrl": "https://alltokens.si",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L1125-L1145"
          ]
        },
        {
          "id": "alltokens--v4",
          "label": "Anthropic Bearer",
          "protocol": "anthropic_messages",
          "baseUrl": "https://alltokens.si",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "defaultModel": "claude-sonnet-5.5",
          "sourceRefs": [
            "claudeProviderPresets.ts#L1142-L1164"
          ]
        },
        {
          "id": "alltokens--v5",
          "label": "OpenAI Responses · 完整根",
          "protocol": "openai_responses",
          "baseUrl": "https://alltokens.cc/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "gpt-6.1-sol",
          "sourceRefs": [
            "codexProviderPresets.ts#L1608-L1624",
            "piProviderPresets.ts#L1295-L1313",
            "hermesProviderPresets.ts#L1488-L1512",
            "openclawProviderPresets.ts#L2781-L2813",
            "opencodeProviderPresets.ts#L2241-L2287"
          ]
        },
        {
          "id": "alltokens--v6",
          "label": "OpenAI Responses · 完整根",
          "protocol": "openai_responses",
          "baseUrl": "https://alltokens.si/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "gpt-6.1-sol",
          "sourceRefs": [
            "codexProviderPresets.ts#L1625-L1642"
          ]
        },
        {
          "id": "alltokens--v7",
          "label": "OpenAI Chat · 完整根",
          "protocol": "openai_chat",
          "baseUrl": "https://alltokens.si/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "gpt-6.1-sol",
          "sourceRefs": [
            "piProviderPresets.ts#L1314-L1336",
            "hermesProviderPresets.ts#L1513-L1534",
            "openclawProviderPresets.ts#L2814-L2864",
            "opencodeProviderPresets.ts#L2288-L2316"
          ]
        },
        {
          "id": "alltokens--v8",
          "label": "Gemini",
          "protocol": "gemini",
          "baseUrl": "https://alltokens.cc",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "gemini-3.8-flash",
          "sourceRefs": [
            "geminiProviderPresets.ts#L798-L818"
          ]
        },
        {
          "id": "alltokens--v9",
          "label": "Gemini",
          "protocol": "gemini",
          "baseUrl": "https://alltokens.si",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "gemini-3.8-flash-high",
          "sourceRefs": [
            "geminiProviderPresets.ts#L819-L841"
          ]
        },
        {
          "id": "alltokens--v10",
          "label": "OpenAI Responses · 完整根 · grok-4.7",
          "protocol": "openai_responses",
          "baseUrl": "https://alltokens.cc/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "grok-4.7",
          "sourceRefs": [
            "grokBuildProviderPresets.ts#L579-L591"
          ]
        },
        {
          "id": "alltokens--v11",
          "label": "OpenAI Responses · 完整根 · grok-4.7",
          "protocol": "openai_responses",
          "baseUrl": "https://alltokens.si/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "grok-4.7",
          "sourceRefs": [
            "grokBuildProviderPresets.ts#L592-L609"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "amux",
      "name": "Amux",
      "aliases": [
        "amux.ai",
        "api.amux.ai"
      ],
      "tags": [
        "aggregator"
      ],
      "variants": [
        {
          "id": "amux--v1",
          "label": "Anthropic Messages",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.amux.ai",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L1193-L1203"
          ]
        },
        {
          "id": "amux--v2",
          "label": "Anthropic Bearer",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.amux.ai",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "sourceRefs": [
            "claudeProviderPresets.ts#L1222-L1234"
          ]
        },
        {
          "id": "amux--v3",
          "label": "OpenAI Responses · 完整根",
          "protocol": "openai_responses",
          "baseUrl": "https://api.amux.ai/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "gpt-6.1-sol",
          "sourceRefs": [
            "codexProviderPresets.ts#L1700-L1713"
          ]
        },
        {
          "id": "amux--v4",
          "label": "OpenAI Chat · 完整根",
          "protocol": "openai_chat",
          "baseUrl": "https://api.amux.ai/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "gpt-6.1-sol",
          "sourceRefs": [
            "piProviderPresets.ts#L1375-L1389",
            "hermesProviderPresets.ts#L1596-L1612",
            "openclawProviderPresets.ts#L2976-L3003",
            "opencodeProviderPresets.ts#L2413-L2436"
          ]
        },
        {
          "id": "amux--v5",
          "label": "OpenAI Responses · 完整根 · grok-4.7",
          "protocol": "openai_responses",
          "baseUrl": "https://api.amux.ai/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "grok-4.7",
          "sourceRefs": [
            "grokBuildProviderPresets.ts#L640-L649"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "anthropic",
      "name": "Anthropic",
      "aliases": [
        "Anthropic API",
        "Claude",
        "Claude Code",
        "Claude Desktop",
        "Claude Desktop Official",
        "Claude Official",
        "claude.com",
        "www.anthropic.com",
        "api.anthropic.com"
      ],
      "tags": [
        "official",
        "official_api_documentation"
      ],
      "variants": [
        {
          "id": "anthropic--v1",
          "label": "Anthropic Messages",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.anthropic.com",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "https://platform.claude.com/docs/en/api/messages"
          ]
        }
      ],
      "restrictedEntries": [
        {
          "id": "anthropic--r1",
          "label": "Claude Desktop Official",
          "category": "oauth",
          "oauthProvider": "claude",
          "reason": "依赖产品登录或托管 OAuth，请使用内置 claude OAuth 登录入口。",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L185-L199",
            "claudeProviderPresets.ts#L99-L114"
          ]
        }
      ]
    },
    {
      "id": "apikey-fun",
      "name": "APIKEY.FUN",
      "aliases": [
        "apikey.fan",
        "api.apikey.fan"
      ],
      "tags": [
        "third_party"
      ],
      "variants": [
        {
          "id": "apikey-fun--v1",
          "label": "Anthropic Messages",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.apikey.fan",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "claude-opus-5-5",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L678-L695",
            "piProviderPresets.ts#L872-L888",
            "hermesProviderPresets.ts#L866-L884",
            "openclawProviderPresets.ts#L1807-L1839"
          ]
        },
        {
          "id": "apikey-fun--v2",
          "label": "Anthropic Bearer",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.apikey.fan",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "sourceRefs": [
            "claudeProviderPresets.ts#L649-L668"
          ]
        },
        {
          "id": "apikey-fun--v3",
          "label": "OpenAI Responses · 完整根",
          "protocol": "openai_responses",
          "baseUrl": "https://api.apikey.fan/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "gpt-6.1-sol",
          "sourceRefs": [
            "codexProviderPresets.ts#L1045-L1070"
          ]
        },
        {
          "id": "apikey-fun--v4",
          "label": "Gemini",
          "protocol": "gemini",
          "baseUrl": "https://api.apikey.fan",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "gemini-3.8-flash",
          "sourceRefs": [
            "geminiProviderPresets.ts#L474-L497"
          ]
        },
        {
          "id": "apikey-fun--v5",
          "label": "Anthropic Messages · 完整根",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.apikey.fan/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "opencodeProviderPresets.ts#L1530-L1555"
          ]
        },
        {
          "id": "apikey-fun--v6",
          "label": "OpenAI Responses · 完整根 · grok-4.7",
          "protocol": "openai_responses",
          "baseUrl": "https://api.apikey.fan/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "grok-4.7",
          "sourceRefs": [
            "grokBuildProviderPresets.ts#L354-L370"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "apinebula",
      "name": "APINebula",
      "aliases": [
        "银河录像局",
        "apinebula.ai"
      ],
      "tags": [
        "third_party"
      ],
      "variants": [
        {
          "id": "apinebula--v1",
          "label": "Anthropic Messages",
          "protocol": "anthropic_messages",
          "baseUrl": "https://apinebula.ai",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L296-L309"
          ]
        },
        {
          "id": "apinebula--v2",
          "label": "Anthropic Bearer",
          "protocol": "anthropic_messages",
          "baseUrl": "https://apinebula.ai",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "sourceRefs": [
            "claudeProviderPresets.ts#L237-L252"
          ]
        },
        {
          "id": "apinebula--v3",
          "label": "OpenAI Responses · 完整根",
          "protocol": "openai_responses",
          "baseUrl": "https://apinebula.ai/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "gpt-6.1-sol",
          "sourceRefs": [
            "codexProviderPresets.ts#L530-L551"
          ]
        },
        {
          "id": "apinebula--v4",
          "label": "OpenAI Chat · 完整根",
          "protocol": "openai_chat",
          "baseUrl": "https://apinebula.ai/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "gpt-6.1-sol",
          "sourceRefs": [
            "piProviderPresets.ts#L450-L466",
            "hermesProviderPresets.ts#L389-L407",
            "openclawProviderPresets.ts#L855-L881",
            "opencodeProviderPresets.ts#L852-L877"
          ]
        },
        {
          "id": "apinebula--v5",
          "label": "Gemini",
          "protocol": "gemini",
          "baseUrl": "https://apinebula.ai",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "gemini-3.8-flash",
          "sourceRefs": [
            "geminiProviderPresets.ts#L80-L99"
          ]
        },
        {
          "id": "apinebula--v6",
          "label": "OpenAI Responses · 完整根 · grok-4.7",
          "protocol": "openai_responses",
          "baseUrl": "https://apinebula.ai/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "grok-4.7",
          "sourceRefs": [
            "grokBuildProviderPresets.ts#L104-L116"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "apione",
      "name": "APIONE",
      "aliases": [
        "apione.ai",
        "api.apione.ai"
      ],
      "tags": [
        "aggregator"
      ],
      "variants": [
        {
          "id": "apione--v1",
          "label": "Anthropic Messages",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.apione.ai",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L1146-L1159"
          ]
        },
        {
          "id": "apione--v2",
          "label": "Anthropic Bearer",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.apione.ai",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "sourceRefs": [
            "claudeProviderPresets.ts#L1165-L1181"
          ]
        },
        {
          "id": "apione--v3",
          "label": "OpenAI Responses · 完整根",
          "protocol": "openai_responses",
          "baseUrl": "https://api.apione.ai/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "gpt-6.2-sol",
          "sourceRefs": [
            "codexProviderPresets.ts#L1643-L1660",
            "piProviderPresets.ts#L1337-L1355",
            "hermesProviderPresets.ts#L1535-L1555",
            "openclawProviderPresets.ts#L2865-L2903",
            "opencodeProviderPresets.ts#L2317-L2351"
          ]
        },
        {
          "id": "apione--v4",
          "label": "Gemini",
          "protocol": "gemini",
          "baseUrl": "https://api.apione.ai",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "gemini-3.8-flash",
          "sourceRefs": [
            "geminiProviderPresets.ts#L842-L862"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "astron",
      "name": "Astron",
      "aliases": [
        "Astron Coding Plan",
        "Astron MaaS",
        "iflytek",
        "spark",
        "xfyun",
        "星火",
        "星辰",
        "讯飞",
        "maas.xfyun.cn",
        "maas-api.cn-huabei-1.xf-yun.com",
        "maas-coding-api.cn-huabei-1.xf-yun.com"
      ],
      "tags": [
        "cn_official"
      ],
      "variants": [
        {
          "id": "astron--v1",
          "label": "payg · Anthropic Bearer",
          "plan": "payg",
          "protocol": "anthropic_messages",
          "baseUrl": "https://maas-api.cn-huabei-1.xf-yun.com/anthropic",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "defaultModel": "spark-x2.6",
          "sourceRefs": [
            "claudeProviderPresets.ts#L1639-L1665"
          ]
        },
        {
          "id": "astron--v2",
          "label": "codingPlan · Anthropic Bearer",
          "plan": "codingPlan",
          "protocol": "anthropic_messages",
          "baseUrl": "https://maas-coding-api.cn-huabei-1.xf-yun.com/anthropic",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "defaultModel": "astron-code-latest",
          "sourceRefs": [
            "claudeProviderPresets.ts#L1666-L1694"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "astron-coding-plan",
      "name": "Astron Coding Plan",
      "aliases": [
        "iflytek",
        "spark",
        "xfyun",
        "星火",
        "讯飞",
        "maas.xfyun.cn",
        "maas-coding-api.cn-huabei-1.xf-yun.com"
      ],
      "tags": [
        "cn_official"
      ],
      "variants": [
        {
          "id": "astron-coding-plan--v1",
          "label": "OpenAI Responses · 完整根",
          "protocol": "openai_responses",
          "baseUrl": "https://maas-coding-api.cn-huabei-1.xf-yun.com/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "astron-code-latest",
          "sourceRefs": [
            "codexProviderPresets.ts#L3224-L3251"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "atlascloud",
      "name": "AtlasCloud",
      "aliases": [
        "www.atlascloud.ai",
        "api.atlascloud.ai"
      ],
      "tags": [
        "aggregator"
      ],
      "variants": [
        {
          "id": "atlascloud--v1",
          "label": "Anthropic Messages",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.atlascloud.ai",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L1204-L1215"
          ]
        },
        {
          "id": "atlascloud--v2",
          "label": "Anthropic Bearer",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.atlascloud.ai",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "defaultModel": "zai-org/glm-5.3",
          "sourceRefs": [
            "claudeProviderPresets.ts#L1235-L1253"
          ]
        },
        {
          "id": "atlascloud--v3",
          "label": "OpenAI Chat · 完整根",
          "protocol": "openai_chat",
          "baseUrl": "https://api.atlascloud.ai/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "zai-org/glm-5.3",
          "sourceRefs": [
            "codexProviderPresets.ts#L1714-L1751",
            "piProviderPresets.ts#L1390-L1408",
            "hermesProviderPresets.ts#L1613-L1637",
            "openclawProviderPresets.ts#L3004-L3052",
            "opencodeProviderPresets.ts#L2437-L2464"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "aws-bedrock",
      "name": "AWS Bedrock",
      "aliases": [
        "amazon",
        "AWS Bedrock (AKSK)",
        "AWS Bedrock (API Key)",
        "亚马逊",
        "aws.amazon.com",
        "bedrock-runtime.us-east-1.amazonaws.com",
        "bedrock-runtime.us-west-2.amazonaws.com"
      ],
      "tags": [
        "cloud_provider",
        "official_api_documentation"
      ],
      "variants": [],
      "restrictedEntries": [
        {
          "id": "aws-bedrock--r1",
          "label": "AWS Bedrock (AKSK)",
          "category": "cloud_signature",
          "endpointTemplate": "https://bedrock-runtime.${AWS_REGION}.amazonaws.com",
          "reason": "依赖 AWS Bedrock 原生 Invoke/Converse API 或 SigV4/Bedrock Token 认证，需独立云签名支持。",
          "sourceRefs": [
            "claudeProviderPresets.ts#L2973-L3013",
            "claudeProviderPresets.ts#L3014-L3044"
          ]
        },
        {
          "id": "aws-bedrock--r2",
          "label": "AWS Bedrock",
          "category": "cloud_signature",
          "endpointTemplate": "https://bedrock-runtime.us-east-1.amazonaws.com",
          "reason": "依赖 AWS Bedrock 原生 Invoke/Converse API 或 SigV4/Bedrock Token 认证，需独立云签名支持。",
          "sourceRefs": [
            "piProviderPresets.ts#L2719-L2754"
          ]
        },
        {
          "id": "aws-bedrock--r3",
          "label": "AWS Bedrock",
          "category": "cloud_signature",
          "endpointTemplate": "https://bedrock-runtime.us-west-2.amazonaws.com",
          "reason": "依赖 AWS Bedrock 原生 Invoke/Converse API 或 SigV4/Bedrock Token 认证，需独立云签名支持。",
          "sourceRefs": [
            "openclawProviderPresets.ts#L6222-L6254"
          ]
        },
        {
          "id": "aws-bedrock--r4",
          "label": "AWS Bedrock",
          "category": "cloud_signature",
          "reason": "依赖 AWS Bedrock 原生 Invoke/Converse API 或 SigV4/Bedrock Token 认证，需独立云签名支持。",
          "sourceRefs": [
            "opencodeProviderPresets.ts#L4066-L4119"
          ]
        },
        {
          "id": "aws-bedrock--r5",
          "label": "AWS Bedrock (openai_responses)",
          "category": "needs_parameters",
          "endpointTemplate": "https://bedrock-runtime.${AWS_REGION}.amazonaws.com/openai/v1",
          "reason": "端点包含区域/资源/网关 ID 等占位参数，需补全实际端点后使用自定义模式保存。",
          "sourceRefs": [
            "https://docs.aws.amazon.com/bedrock/latest/userguide/inference-responses-api.html",
            "https://docs.aws.amazon.com/bedrock/latest/userguide/inference-chat-completions.html"
          ]
        },
        {
          "id": "aws-bedrock--r6",
          "label": "AWS Bedrock (openai_responses)",
          "category": "needs_parameters",
          "endpointTemplate": "https://bedrock-mantle.${AWS_REGION}.api.aws/v1",
          "reason": "端点包含区域/资源/网关 ID 等占位参数，需补全实际端点后使用自定义模式保存。",
          "sourceRefs": [
            "https://docs.aws.amazon.com/bedrock/latest/userguide/inference-responses-api.html",
            "https://docs.aws.amazon.com/bedrock/latest/userguide/inference-chat-completions.html"
          ]
        },
        {
          "id": "aws-bedrock--r7",
          "label": "AWS Bedrock (openai_responses)",
          "category": "needs_parameters",
          "endpointTemplate": "https://bedrock-mantle.${AWS_REGION}.api.aws/openai/v1",
          "reason": "端点包含区域/资源/网关 ID 等占位参数，需补全实际端点后使用自定义模式保存。",
          "sourceRefs": [
            "https://docs.aws.amazon.com/bedrock/latest/userguide/inference-responses-api.html"
          ]
        }
      ]
    },
    {
      "id": "azure-openai",
      "name": "Azure OpenAI",
      "aliases": [
        "foundry",
        "microsoft",
        "微软",
        "learn.microsoft.com"
      ],
      "tags": [
        "official_api_documentation",
        "third_party"
      ],
      "variants": [],
      "restrictedEntries": [
        {
          "id": "azure-openai--r1",
          "label": "Azure OpenAI (openai_responses)",
          "category": "needs_parameters",
          "endpointTemplate": "https://YOUR_RESOURCE_NAME.openai.azure.com/openai",
          "reason": "端点包含资源占位符（如 YOUR_RESOURCE_NAME），需补全后使用自定义模式保存。",
          "sourceRefs": [
            "codexProviderPresets.ts#L1767-L1793"
          ]
        },
        {
          "id": "azure-openai--r2",
          "label": "Azure OpenAI (openai_responses)",
          "category": "needs_parameters",
          "endpointTemplate": "https://${AZURE_RESOURCE}.openai.azure.com/openai/v1",
          "reason": "端点包含区域/资源/网关 ID 等占位参数，需补全实际端点后使用自定义模式保存。",
          "sourceRefs": [
            "https://learn.microsoft.com/en-us/azure/foundry/foundry-models/concepts/endpoints"
          ]
        }
      ]
    },
    {
      "id": "baidu-qianfan",
      "name": "Baidu Qianfan",
      "aliases": [
        "Baidu Qianfan Coding Plan",
        "Baidu Qianfan Token Plan",
        "千帆",
        "文心",
        "百度",
        "百度智能云",
        "百度千帆",
        "cloud.baidu.com",
        "qianfan.baidubce.com"
      ],
      "tags": [
        "cn_official"
      ],
      "variants": [
        {
          "id": "baidu-qianfan--v1",
          "label": "codingPlan · Anthropic Messages",
          "plan": "codingPlan",
          "protocol": "anthropic_messages",
          "baseUrl": "https://qianfan.baidubce.com/anthropic/coding",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L1523-L1542"
          ]
        },
        {
          "id": "baidu-qianfan--v2",
          "label": "codingPlan · Anthropic Bearer",
          "plan": "codingPlan",
          "protocol": "anthropic_messages",
          "baseUrl": "https://qianfan.baidubce.com/anthropic/coding",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "defaultModel": "qianfan-code-latest",
          "sourceRefs": [
            "claudeProviderPresets.ts#L1589-L1610"
          ]
        },
        {
          "id": "baidu-qianfan--v3",
          "label": "tokenPlan · Anthropic Messages",
          "plan": "tokenPlan",
          "protocol": "anthropic_messages",
          "baseUrl": "https://qianfan.baidubce.com/anthropic/tokenplan/personal",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L1543-L1571"
          ]
        },
        {
          "id": "baidu-qianfan--v4",
          "label": "tokenPlan · Anthropic Bearer",
          "plan": "tokenPlan",
          "protocol": "anthropic_messages",
          "baseUrl": "https://qianfan.baidubce.com/anthropic/tokenplan/personal",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "defaultModel": "deepseek-v4-flash",
          "sourceRefs": [
            "claudeProviderPresets.ts#L1611-L1638"
          ]
        },
        {
          "id": "baidu-qianfan--v5",
          "label": "codingPlan · OpenAI Chat · 完整根",
          "plan": "codingPlan",
          "protocol": "openai_chat",
          "baseUrl": "https://qianfan.baidubce.com/v2/coding",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "qianfan-code-latest",
          "sourceRefs": [
            "codexProviderPresets.ts#L1986-L2025"
          ]
        },
        {
          "id": "baidu-qianfan--v6",
          "label": "tokenPlan · OpenAI Chat · 完整根",
          "plan": "tokenPlan",
          "protocol": "openai_chat",
          "baseUrl": "https://qianfan.baidubce.com/v2/tokenplan/personal",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "deepseek-v4-flash",
          "sourceRefs": [
            "codexProviderPresets.ts#L2026-L2105"
          ]
        }
      ],
      "restrictedEntries": [
        {
          "id": "baidu-qianfan--r1",
          "label": "Baidu Qianfan (codex)",
          "category": "adapter_required",
          "endpointTemplate": "https://qianfan.baidubce.com/v2",
          "reason": "依赖requires_openai_auth=true，无法直接按标准静态 API Key 模板映射，请改用同厂标准静态 Key 变体或自定义配置。",
          "sourceRefs": [
            "codexProviderPresets.ts#L1952-L1985"
          ]
        }
      ]
    },
    {
      "id": "baidu-qianfan-token-plan",
      "name": "Baidu Qianfan Token Plan",
      "aliases": [
        "千帆",
        "文心",
        "百度",
        "cloud.baidu.com",
        "qianfan.baidubce.com"
      ],
      "tags": [
        "cn_official"
      ],
      "variants": [
        {
          "id": "baidu-qianfan-token-plan--v1",
          "label": "OpenAI Chat · 完整根",
          "protocol": "openai_chat",
          "baseUrl": "https://qianfan.baidubce.com/v2/tokenplan/personal",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "deepseek-v4-flash",
          "sourceRefs": [
            "hermesProviderPresets.ts#L2057-L2085",
            "openclawProviderPresets.ts#L3782-L3830",
            "opencodeProviderPresets.ts#L2868-L2909"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "bailing",
      "name": "BaiLing",
      "aliases": [
        "ling",
        "百灵",
        "蚂蚁",
        "developer.ant-ling.com",
        "api.ant-ling.com"
      ],
      "tags": [
        "cn_official"
      ],
      "variants": [
        {
          "id": "bailing--v1",
          "label": "Anthropic Messages",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.ant-ling.com/anthropic",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "Ling-2.6-1T",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L1861-L1871",
            "hermesProviderPresets.ts#L2436-L2452"
          ]
        },
        {
          "id": "bailing--v2",
          "label": "Anthropic Bearer",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.ant-ling.com/anthropic",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "defaultModel": "Ling-2.6-1T",
          "sourceRefs": [
            "claudeProviderPresets.ts#L2040-L2056"
          ]
        },
        {
          "id": "bailing--v3",
          "label": "OpenAI Chat · 完整根",
          "protocol": "openai_chat",
          "baseUrl": "https://api.ant-ling.com/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "Ling-2.6-1T",
          "sourceRefs": [
            "codexProviderPresets.ts#L3252-L3273",
            "piProviderPresets.ts#L1805-L1823",
            "openclawProviderPresets.ts#L4340-L4370",
            "opencodeProviderPresets.ts#L3420-L3445"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "baseten",
      "name": "Baseten",
      "aliases": [
        "www.baseten.co",
        "inference.baseten.co"
      ],
      "tags": [
        "aggregator"
      ],
      "variants": [
        {
          "id": "baseten--v1",
          "label": "Anthropic Messages",
          "protocol": "anthropic_messages",
          "baseUrl": "https://inference.baseten.co",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L1961-L1981"
          ]
        },
        {
          "id": "baseten--v2",
          "label": "Anthropic Bearer",
          "protocol": "anthropic_messages",
          "baseUrl": "https://inference.baseten.co",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "defaultModel": "zai-org/GLM-5.3",
          "sourceRefs": [
            "claudeProviderPresets.ts#L2159-L2183"
          ]
        },
        {
          "id": "baseten--v3",
          "label": "OpenAI Chat · 完整根",
          "protocol": "openai_chat",
          "baseUrl": "https://inference.baseten.co/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "zai-org/GLM-5.3",
          "sourceRefs": [
            "codexProviderPresets.ts#L3372-L3448",
            "piProviderPresets.ts#L2067-L2113",
            "hermesProviderPresets.ts#L2545-L2581",
            "openclawProviderPresets.ts#L4796-L4863"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "botcf",
      "name": "BotCF",
      "aliases": [
        "botcf.com"
      ],
      "tags": [
        "aggregator"
      ],
      "variants": [
        {
          "id": "botcf--v1",
          "label": "Anthropic Messages",
          "protocol": "anthropic_messages",
          "baseUrl": "https://botcf.com",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "claude-opus-5-5",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L2575-L2590",
            "piProviderPresets.ts#L3226-L3240",
            "hermesProviderPresets.ts#L3537-L3553",
            "openclawProviderPresets.ts#L6532-L6562"
          ]
        },
        {
          "id": "botcf--v2",
          "label": "Anthropic Bearer",
          "protocol": "anthropic_messages",
          "baseUrl": "https://botcf.com",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "sourceRefs": [
            "claudeProviderPresets.ts#L3190-L3202"
          ]
        },
        {
          "id": "botcf--v3",
          "label": "OpenAI Responses · 完整根",
          "protocol": "openai_responses",
          "baseUrl": "https://botcf.com/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "gpt-6.1-sol",
          "sourceRefs": [
            "codexProviderPresets.ts#L5020-L5032"
          ]
        },
        {
          "id": "botcf--v4",
          "label": "Anthropic Messages · 完整根",
          "protocol": "anthropic_messages",
          "baseUrl": "https://botcf.com/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "opencodeProviderPresets.ts#L4453-L4476"
          ]
        },
        {
          "id": "botcf--v5",
          "label": "OpenAI Responses · 完整根 · grok-4.7",
          "protocol": "openai_responses",
          "baseUrl": "https://botcf.com/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "grok-4.7",
          "sourceRefs": [
            "grokBuildProviderPresets.ts#L778-L786"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "buytoken",
      "name": "BuyToken",
      "aliases": [
        "buytoken.work",
        "api.buytoken.work"
      ],
      "tags": [
        "aggregator"
      ],
      "variants": [
        {
          "id": "buytoken--v1",
          "label": "Anthropic Messages",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.buytoken.work",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "claude-opus-5-5",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L455-L474",
            "piProviderPresets.ts#L595-L611",
            "hermesProviderPresets.ts#L576-L594",
            "openclawProviderPresets.ts#L1123-L1154"
          ]
        },
        {
          "id": "buytoken--v2",
          "label": "Anthropic Bearer",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.buytoken.work",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "sourceRefs": [
            "claudeProviderPresets.ts#L411-L429"
          ]
        },
        {
          "id": "buytoken--v3",
          "label": "OpenAI Responses · 完整根",
          "protocol": "openai_responses",
          "baseUrl": "https://api.buytoken.work/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "gpt-5.6-sol",
          "sourceRefs": [
            "codexProviderPresets.ts#L708-L723"
          ]
        },
        {
          "id": "buytoken--v4",
          "label": "Gemini",
          "protocol": "gemini",
          "baseUrl": "https://api.buytoken.work",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "gemini-3.8-flash",
          "sourceRefs": [
            "geminiProviderPresets.ts#L264-L284"
          ]
        },
        {
          "id": "buytoken--v5",
          "label": "Anthropic Messages · 完整根",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.buytoken.work/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "opencodeProviderPresets.ts#L1075-L1100"
          ]
        },
        {
          "id": "buytoken--v6",
          "label": "OpenAI Responses · 完整根 · grok-4.7",
          "protocol": "openai_responses",
          "baseUrl": "https://api.buytoken.work/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "grok-4.7",
          "sourceRefs": [
            "grokBuildProviderPresets.ts#L231-L246"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "byteplus",
      "name": "BytePlus",
      "aliases": [
        "www.byteplus.com",
        "ark.ap-southeast.bytepluses.com"
      ],
      "tags": [
        "cn_official"
      ],
      "variants": [
        {
          "id": "byteplus--v1",
          "label": "Anthropic Messages",
          "protocol": "anthropic_messages",
          "baseUrl": "https://ark.ap-southeast.bytepluses.com/api/coding",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "ark-code-latest",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L828-L847",
            "hermesProviderPresets.ts#L1080-L1104"
          ]
        },
        {
          "id": "byteplus--v2",
          "label": "Anthropic Bearer",
          "protocol": "anthropic_messages",
          "baseUrl": "https://ark.ap-southeast.bytepluses.com/api/coding",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "defaultModel": "ark-code-latest",
          "sourceRefs": [
            "claudeProviderPresets.ts#L817-L839"
          ]
        },
        {
          "id": "byteplus--v3",
          "label": "OpenAI Chat · 完整根",
          "protocol": "openai_chat",
          "baseUrl": "https://ark.ap-southeast.bytepluses.com/api/coding/v3",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "piProviderPresets.ts#L1055-L1074",
            "openclawProviderPresets.ts#L2186-L2216",
            "opencodeProviderPresets.ts#L1820-L1848"
          ]
        }
      ],
      "restrictedEntries": [
        {
          "id": "byteplus--r1",
          "label": "BytePlus (codex)",
          "category": "adapter_required",
          "endpointTemplate": "https://ark.ap-southeast.bytepluses.com/api/coding/v3",
          "reason": "依赖requires_openai_auth=true，无法直接按标准静态 API Key 模板映射，请改用同厂标准静态 Key 变体或自定义配置。",
          "sourceRefs": [
            "codexProviderPresets.ts#L1246-L1282"
          ]
        }
      ]
    },
    {
      "id": "ccsub",
      "name": "CCSub",
      "aliases": [
        "www.ccsub.net"
      ],
      "tags": [
        "aggregator"
      ],
      "variants": [
        {
          "id": "ccsub--v1",
          "label": "Anthropic Messages",
          "protocol": "anthropic_messages",
          "baseUrl": "https://www.ccsub.net",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L965-L976"
          ]
        },
        {
          "id": "ccsub--v2",
          "label": "Anthropic Bearer",
          "protocol": "anthropic_messages",
          "baseUrl": "https://www.ccsub.net",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "sourceRefs": [
            "claudeProviderPresets.ts#L967-L980"
          ]
        },
        {
          "id": "ccsub--v3",
          "label": "OpenAI Responses · 完整根",
          "protocol": "openai_responses",
          "baseUrl": "https://www.ccsub.net/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "gpt-6-astra",
          "sourceRefs": [
            "codexProviderPresets.ts#L1451-L1465"
          ]
        },
        {
          "id": "ccsub--v4",
          "label": "OpenAI Chat · 完整根",
          "protocol": "openai_chat",
          "baseUrl": "https://www.ccsub.net/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "gpt-6.1-sol",
          "sourceRefs": [
            "piProviderPresets.ts#L1119-L1140",
            "hermesProviderPresets.ts#L1289-L1308",
            "openclawProviderPresets.ts#L2437-L2488",
            "opencodeProviderPresets.ts#L1912-L1947"
          ]
        },
        {
          "id": "ccsub--v5",
          "label": "Gemini",
          "protocol": "gemini",
          "baseUrl": "https://www.ccsub.net",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "gemini-3.5-flash",
          "sourceRefs": [
            "geminiProviderPresets.ts#L604-L622"
          ]
        },
        {
          "id": "ccsub--v6",
          "label": "OpenAI Responses · 完整根 · grok-4.7",
          "protocol": "openai_responses",
          "baseUrl": "https://www.ccsub.net/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "grok-4.7",
          "sourceRefs": [
            "grokBuildProviderPresets.ts#L470-L480"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "cherryin",
      "name": "CherryIN",
      "aliases": [
        "open.cherryin.ai",
        "open.cherryin.net"
      ],
      "tags": [
        "aggregator"
      ],
      "variants": [
        {
          "id": "cherryin--v1",
          "label": "Anthropic Messages",
          "protocol": "anthropic_messages",
          "baseUrl": "https://open.cherryin.net",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "anthropic/claude-opus-5.5",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L1886-L1902",
            "piProviderPresets.ts#L1989-L2003",
            "hermesProviderPresets.ts#L2471-L2503",
            "openclawProviderPresets.ts#L4548-L4603"
          ]
        },
        {
          "id": "cherryin--v2",
          "label": "Anthropic Bearer",
          "protocol": "anthropic_messages",
          "baseUrl": "https://open.cherryin.net",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "defaultModel": "anthropic/claude-sonnet-5.5",
          "sourceRefs": [
            "claudeProviderPresets.ts#L2075-L2092"
          ]
        },
        {
          "id": "cherryin--v3",
          "label": "OpenAI Responses · 完整根",
          "protocol": "openai_responses",
          "baseUrl": "https://open.cherryin.net/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "openai/gpt-6.1-sol",
          "sourceRefs": [
            "codexProviderPresets.ts#L4685-L4698"
          ]
        },
        {
          "id": "cherryin--v4",
          "label": "Gemini",
          "protocol": "gemini",
          "baseUrl": "https://open.cherryin.net",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "google/gemini-3.8-flash",
          "sourceRefs": [
            "geminiProviderPresets.ts#L944-L961"
          ]
        },
        {
          "id": "cherryin--v5",
          "label": "Anthropic Messages · 完整根",
          "protocol": "anthropic_messages",
          "baseUrl": "https://open.cherryin.net/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "opencodeProviderPresets.ts#L3697-L3735"
          ]
        },
        {
          "id": "cherryin--v6",
          "label": "OpenAI Responses · 完整根 · x-ai/grok-4.7",
          "protocol": "openai_responses",
          "baseUrl": "https://open.cherryin.net/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "x-ai/grok-4.7",
          "sourceRefs": [
            "grokBuildProviderPresets.ts#L663-L676"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "claudeapi",
      "name": "ClaudeAPI",
      "aliases": [
        "www.apito.ai",
        "gw.apito.ai"
      ],
      "tags": [
        "aggregator"
      ],
      "variants": [
        {
          "id": "claudeapi--v1",
          "label": "Anthropic Messages",
          "protocol": "anthropic_messages",
          "baseUrl": "https://gw.apito.ai",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L714-L724"
          ]
        },
        {
          "id": "claudeapi--v2",
          "label": "Anthropic Bearer",
          "protocol": "anthropic_messages",
          "baseUrl": "https://gw.apito.ai",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "sourceRefs": [
            "claudeProviderPresets.ts#L689-L701"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "claudecn",
      "name": "ClaudeCN",
      "aliases": [
        "claudecn.top"
      ],
      "tags": [
        "third_party"
      ],
      "variants": [
        {
          "id": "claudecn--v1",
          "label": "Anthropic Messages",
          "protocol": "anthropic_messages",
          "baseUrl": "https://claudecn.top",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "claude-sonnet-5-5",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L771-L783",
            "piProviderPresets.ts#L994-L1010",
            "hermesProviderPresets.ts#L1000-L1025",
            "openclawProviderPresets.ts#L2088-L2119",
            "opencodeProviderPresets.ts#L1732-L1757"
          ]
        },
        {
          "id": "claudecn--v2",
          "label": "Anthropic Bearer",
          "protocol": "anthropic_messages",
          "baseUrl": "https://claudecn.top",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "sourceRefs": [
            "claudeProviderPresets.ts#L754-L768"
          ]
        },
        {
          "id": "claudecn--v3",
          "label": "OpenAI Responses · 完整根",
          "protocol": "openai_responses",
          "baseUrl": "https://claudecn.top/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "gpt-6.1-sol",
          "sourceRefs": [
            "codexProviderPresets.ts#L1155-L1169"
          ]
        },
        {
          "id": "claudecn--v4",
          "label": "OpenAI Responses · 完整根 · grok-4.7",
          "protocol": "openai_responses",
          "baseUrl": "https://claudecn.top/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "grok-4.7",
          "sourceRefs": [
            "grokBuildProviderPresets.ts#L410-L420"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "clinepass",
      "name": "ClinePass",
      "aliases": [
        "docs.cline.bot",
        "api.cline.bot"
      ],
      "tags": [
        "third_party"
      ],
      "variants": [
        {
          "id": "clinepass--v1",
          "label": "OpenAI Chat · 完整根",
          "protocol": "openai_chat",
          "baseUrl": "https://api.cline.bot/api/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "cline-pass/kimi-k3.1-pro",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L2189-L2207",
            "claudeProviderPresets.ts#L2480-L2507",
            "codexProviderPresets.ts#L4090-L4206",
            "piProviderPresets.ts#L2430-L2481",
            "hermesProviderPresets.ts#L3009-L3081",
            "openclawProviderPresets.ts#L5537-L5663",
            "opencodeProviderPresets.ts#L3871-L3970"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "cloudflare-ai-gateway",
      "name": "Cloudflare AI Gateway",
      "aliases": [
        "ai",
        "aig",
        "cf",
        "workers",
        "developers.cloudflare.com"
      ],
      "tags": [
        "cloud_provider"
      ],
      "variants": [],
      "restrictedEntries": [
        {
          "id": "cloudflare-ai-gateway--r1",
          "label": "Cloudflare AI Gateway (anthropic_messages)",
          "category": "needs_parameters",
          "endpointTemplate": "https://gateway.ai.cloudflare.com/v1/YOUR_ACCOUNT_ID/default/anthropic",
          "reason": "端点包含区域/资源/网关 ID 等占位参数，需补全实际端点后使用自定义模式保存。",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L2375-L2393"
          ]
        },
        {
          "id": "cloudflare-ai-gateway--r2",
          "label": "Cloudflare AI Gateway (anthropic_messages)",
          "category": "needs_parameters",
          "endpointTemplate": "https://gateway.ai.cloudflare.com/v1/${ACCOUNT_ID}/${GATEWAY_ID}/anthropic",
          "reason": "端点包含区域/资源/网关 ID 等占位参数，需补全实际端点后使用自定义模式保存。",
          "sourceRefs": [
            "claudeProviderPresets.ts#L2747-L2796"
          ]
        },
        {
          "id": "cloudflare-ai-gateway--r3",
          "label": "Cloudflare AI Gateway (openai_responses)",
          "category": "needs_parameters",
          "endpointTemplate": "https://gateway.ai.cloudflare.com/v1/YOUR_ACCOUNT_ID/default/openai",
          "reason": "端点包含区域/资源/网关 ID 等占位参数，需补全实际端点后使用自定义模式保存。",
          "sourceRefs": [
            "codexProviderPresets.ts#L4536-L4559"
          ]
        },
        {
          "id": "cloudflare-ai-gateway--r4",
          "label": "Cloudflare AI Gateway (openai_chat)",
          "category": "needs_parameters",
          "endpointTemplate": "https://api.cloudflare.com/client/v4/accounts/YOUR_ACCOUNT_ID/ai/v1",
          "reason": "端点包含区域/资源/网关 ID 等占位参数，需补全实际端点后使用自定义模式保存。",
          "sourceRefs": [
            "hermesProviderPresets.ts#L3314-L3352",
            "openclawProviderPresets.ts#L6089-L6155"
          ]
        }
      ]
    },
    {
      "id": "code0",
      "name": "Code0",
      "aliases": [
        "code0.ai"
      ],
      "tags": [
        "aggregator"
      ],
      "variants": [
        {
          "id": "code0--v1",
          "label": "Anthropic Messages",
          "protocol": "anthropic_messages",
          "baseUrl": "https://code0.ai",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L725-L735"
          ]
        },
        {
          "id": "code0--v2",
          "label": "Anthropic Bearer",
          "protocol": "anthropic_messages",
          "baseUrl": "https://code0.ai",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "sourceRefs": [
            "claudeProviderPresets.ts#L702-L714"
          ]
        },
        {
          "id": "code0--v3",
          "label": "OpenAI Responses · 完整根",
          "protocol": "openai_responses",
          "baseUrl": "https://code0.ai/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "gpt-6.1-sol",
          "sourceRefs": [
            "codexProviderPresets.ts#L1091-L1104"
          ]
        },
        {
          "id": "code0--v4",
          "label": "OpenAI Chat · 完整根",
          "protocol": "openai_chat",
          "baseUrl": "https://code0.ai/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "gpt-6.1-sol",
          "sourceRefs": [
            "piProviderPresets.ts#L906-L920",
            "hermesProviderPresets.ts#L904-L920",
            "openclawProviderPresets.ts#L1873-L1900",
            "opencodeProviderPresets.ts#L1582-L1605"
          ]
        },
        {
          "id": "code0--v5",
          "label": "Gemini",
          "protocol": "gemini",
          "baseUrl": "https://code0.ai",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "gemini-3.8-flash",
          "sourceRefs": [
            "geminiProviderPresets.ts#L545-L560"
          ]
        },
        {
          "id": "code0--v6",
          "label": "OpenAI Responses · 完整根 · grok-4.7",
          "protocol": "openai_responses",
          "baseUrl": "https://code0.ai/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "grok-4.7",
          "sourceRefs": [
            "grokBuildProviderPresets.ts#L387-L396"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "codebuddy-official",
      "name": "CodeBuddy Official",
      "aliases": [
        "www.codebuddy.ai"
      ],
      "tags": [
        "official"
      ],
      "variants": [],
      "restrictedEntries": [
        {
          "id": "codebuddy-official--r1",
          "label": "CodeBuddy Official",
          "category": "oauth",
          "reason": "依赖产品登录或托管 OAuth，当前不支持直接 API Key 预设，请使用对应官方登录方式。",
          "sourceRefs": [
            "codebuddyProviderPresets.ts#L54-L62"
          ]
        }
      ]
    },
    {
      "id": "command-code",
      "name": "Command Code",
      "aliases": [
        "commandcode.ai",
        "api.commandcode.ai"
      ],
      "tags": [
        "third_party"
      ],
      "variants": [
        {
          "id": "command-code--v1",
          "label": "OpenAI Chat",
          "protocol": "openai_chat",
          "baseUrl": "https://api.commandcode.ai/provider",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "deepseek/deepseek-v4.1-flash",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L2498-L2517",
            "claudeProviderPresets.ts#L3082-L3101"
          ]
        },
        {
          "id": "command-code--v2",
          "label": "OpenAI Responses · 完整根",
          "protocol": "openai_responses",
          "baseUrl": "https://api.commandcode.ai/provider/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "deepseek/deepseek-v4.1-flash",
          "sourceRefs": [
            "codexProviderPresets.ts#L4823-L4867"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "compshare",
      "name": "Compshare",
      "aliases": [
        "Compshare Coding Plan",
        "UCloud",
        "优云智算",
        "www.compshare.cn",
        "api.modelverse.cn",
        "cp.compshare.cn"
      ],
      "tags": [
        "aggregator"
      ],
      "variants": [
        {
          "id": "compshare--v1",
          "label": "payg · Anthropic Messages",
          "plan": "payg",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.modelverse.cn",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L927-L945"
          ]
        },
        {
          "id": "compshare--v2",
          "label": "payg · Anthropic Bearer",
          "plan": "payg",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.modelverse.cn",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "sourceRefs": [
            "claudeProviderPresets.ts#L925-L945"
          ]
        },
        {
          "id": "compshare--v3",
          "label": "codingPlan · Anthropic Messages",
          "plan": "codingPlan",
          "protocol": "anthropic_messages",
          "baseUrl": "https://cp.compshare.cn",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L946-L964"
          ]
        },
        {
          "id": "compshare--v4",
          "label": "codingPlan · Anthropic Bearer",
          "plan": "codingPlan",
          "protocol": "anthropic_messages",
          "baseUrl": "https://cp.compshare.cn",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "sourceRefs": [
            "claudeProviderPresets.ts#L946-L966"
          ]
        },
        {
          "id": "compshare--v5",
          "label": "payg · OpenAI Responses · 完整根",
          "plan": "payg",
          "protocol": "openai_responses",
          "baseUrl": "https://api.modelverse.cn/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "gpt-6.1-sol",
          "sourceRefs": [
            "codexProviderPresets.ts#L1409-L1429"
          ]
        },
        {
          "id": "compshare--v6",
          "label": "codingPlan · OpenAI Responses · 完整根",
          "plan": "codingPlan",
          "protocol": "openai_responses",
          "baseUrl": "https://cp.compshare.cn/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "gpt-6.1-sol",
          "sourceRefs": [
            "codexProviderPresets.ts#L1430-L1450"
          ]
        },
        {
          "id": "compshare--v7",
          "label": "Gemini",
          "protocol": "gemini",
          "baseUrl": "https://api.modelverse.cn",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "gemini-3.8-flash",
          "sourceRefs": [
            "geminiProviderPresets.ts#L579-L603"
          ]
        },
        {
          "id": "compshare--v8",
          "label": "payg · OpenAI Chat · 完整根",
          "plan": "payg",
          "protocol": "openai_chat",
          "baseUrl": "https://api.modelverse.cn/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "gpt-6-astra",
          "sourceRefs": [
            "hermesProviderPresets.ts#L1230-L1264"
          ]
        },
        {
          "id": "compshare--v9",
          "label": "codingPlan · OpenAI Chat · 完整根",
          "plan": "codingPlan",
          "protocol": "openai_chat",
          "baseUrl": "https://cp.compshare.cn/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "gpt-5.6-sol",
          "sourceRefs": [
            "hermesProviderPresets.ts#L1265-L1288"
          ]
        },
        {
          "id": "compshare--v10",
          "label": "payg · Anthropic Messages · 完整根",
          "plan": "payg",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.modelverse.cn/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "openclawProviderPresets.ts#L2367-L2401"
          ]
        },
        {
          "id": "compshare--v11",
          "label": "codingPlan · Anthropic Messages · 完整根",
          "plan": "codingPlan",
          "protocol": "anthropic_messages",
          "baseUrl": "https://cp.compshare.cn/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "openclawProviderPresets.ts#L2402-L2436"
          ]
        },
        {
          "id": "compshare--v12",
          "label": "payg · OpenAI Responses · 完整根 · grok-4.7",
          "plan": "payg",
          "protocol": "openai_responses",
          "baseUrl": "https://api.modelverse.cn/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "grok-4.7",
          "sourceRefs": [
            "grokBuildProviderPresets.ts#L433-L449"
          ]
        },
        {
          "id": "compshare--v13",
          "label": "codingPlan · OpenAI Responses · 完整根 · grok-4.7",
          "plan": "codingPlan",
          "protocol": "openai_responses",
          "baseUrl": "https://cp.compshare.cn/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "grok-4.7",
          "sourceRefs": [
            "grokBuildProviderPresets.ts#L450-L469"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "crazyrouter",
      "name": "CrazyRouter",
      "aliases": [
        "www.crazyrouter.com",
        "cn.crazyrouter.com"
      ],
      "tags": [
        "third_party"
      ],
      "variants": [
        {
          "id": "crazyrouter--v1",
          "label": "Anthropic Messages",
          "protocol": "anthropic_messages",
          "baseUrl": "https://cn.crazyrouter.com",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "claude-opus-5-5",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L1066-L1080",
            "piProviderPresets.ts#L1240-L1257",
            "hermesProviderPresets.ts#L1408-L1427",
            "opencodeProviderPresets.ts#L2124-L2159"
          ]
        },
        {
          "id": "crazyrouter--v2",
          "label": "Anthropic Bearer",
          "protocol": "anthropic_messages",
          "baseUrl": "https://cn.crazyrouter.com",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "sourceRefs": [
            "claudeProviderPresets.ts#L1073-L1089"
          ]
        },
        {
          "id": "crazyrouter--v3",
          "label": "OpenAI Responses · 完整根",
          "protocol": "openai_responses",
          "baseUrl": "https://cn.crazyrouter.com/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "gpt-6.1-sol",
          "sourceRefs": [
            "codexProviderPresets.ts#L1558-L1573"
          ]
        },
        {
          "id": "crazyrouter--v4",
          "label": "Gemini",
          "protocol": "gemini",
          "baseUrl": "https://cn.crazyrouter.com",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "gemini-3.8-flash",
          "sourceRefs": [
            "geminiProviderPresets.ts#L714-L733"
          ]
        },
        {
          "id": "crazyrouter--v5",
          "label": "Anthropic Messages · 完整根",
          "protocol": "anthropic_messages",
          "baseUrl": "https://cn.crazyrouter.com/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "openclawProviderPresets.ts#L2652-L2684"
          ]
        },
        {
          "id": "crazyrouter--v6",
          "label": "OpenAI Responses · 完整根 · grok-4.7",
          "protocol": "openai_responses",
          "baseUrl": "https://cn.crazyrouter.com/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "grok-4.7",
          "sourceRefs": [
            "grokBuildProviderPresets.ts#L556-L567"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "cubence",
      "name": "Cubence",
      "aliases": [
        "cubence.com",
        "api.cubence.com"
      ],
      "tags": [
        "third_party"
      ],
      "variants": [
        {
          "id": "cubence--v1",
          "label": "Anthropic Messages",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.cubence.com",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "claude-opus-5-5",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L1046-L1065",
            "piProviderPresets.ts#L1222-L1239",
            "hermesProviderPresets.ts#L1388-L1407",
            "openclawProviderPresets.ts#L2619-L2651"
          ]
        },
        {
          "id": "cubence--v2",
          "label": "Anthropic Bearer",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.cubence.com",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "sourceRefs": [
            "claudeProviderPresets.ts#L1051-L1072"
          ]
        },
        {
          "id": "cubence--v3",
          "label": "OpenAI Responses · 完整根",
          "protocol": "openai_responses",
          "baseUrl": "https://api.cubence.com/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "gpt-6.1-sol",
          "sourceRefs": [
            "codexProviderPresets.ts#L1536-L1557"
          ]
        },
        {
          "id": "cubence--v4",
          "label": "Gemini",
          "protocol": "gemini",
          "baseUrl": "https://api.cubence.com",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "gemini-3.8-flash",
          "sourceRefs": [
            "geminiProviderPresets.ts#L689-L713"
          ]
        },
        {
          "id": "cubence--v5",
          "label": "Anthropic Messages · 完整根",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.cubence.com/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "opencodeProviderPresets.ts#L2097-L2123"
          ]
        },
        {
          "id": "cubence--v6",
          "label": "OpenAI Responses · 完整根 · grok-4.7",
          "protocol": "openai_responses",
          "baseUrl": "https://api.cubence.com/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "grok-4.7",
          "sourceRefs": [
            "grokBuildProviderPresets.ts#L538-L555"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "custom-openai-compatible",
      "name": "Custom OpenAI-Compatible",
      "aliases": [],
      "tags": [
        "custom"
      ],
      "variants": [],
      "restrictedEntries": [
        {
          "id": "custom-openai-compatible--r1",
          "label": "Custom OpenAI-Compatible",
          "category": "adapter_required",
          "reason": "缺少端点或无法确定 PCC 线协议，需补证或用户自填。",
          "sourceRefs": [
            "zcodeProviderPresets.ts#L254-L285"
          ]
        }
      ]
    },
    {
      "id": "deepinfra",
      "name": "DeepInfra",
      "aliases": [
        "deep",
        "infra",
        "deepinfra.com",
        "api.deepinfra.com"
      ],
      "tags": [
        "aggregator"
      ],
      "variants": [
        {
          "id": "deepinfra--v1",
          "label": "Anthropic Messages",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.deepinfra.com/anthropic",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L2115-L2145"
          ]
        },
        {
          "id": "deepinfra--v2",
          "label": "Anthropic Bearer",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.deepinfra.com/anthropic",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "defaultModel": "deepseek-ai/DeepSeek-V4.1-Flash-1017",
          "sourceRefs": [
            "claudeProviderPresets.ts#L2396-L2423"
          ]
        },
        {
          "id": "deepinfra--v3",
          "label": "OpenAI Responses · 完整根",
          "protocol": "openai_responses",
          "baseUrl": "https://api.deepinfra.com/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "deepseek-ai/DeepSeek-V4.1-Flash-1017",
          "sourceRefs": [
            "codexProviderPresets.ts#L3889-L3945"
          ]
        },
        {
          "id": "deepinfra--v4",
          "label": "OpenAI Chat · 完整根",
          "protocol": "openai_chat",
          "baseUrl": "https://api.deepinfra.com/v1/openai",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "deepseek-ai/DeepSeek-V4.1-Flash-1017",
          "sourceRefs": [
            "piProviderPresets.ts#L2304-L2341",
            "hermesProviderPresets.ts#L2853-L2889",
            "openclawProviderPresets.ts#L5264-L5331"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "deepseek",
      "name": "DeepSeek",
      "aliases": [
        "深度求索",
        "platform.deepseek.com",
        "api.deepseek.com"
      ],
      "tags": [
        "cn_official",
        "official"
      ],
      "variants": [
        {
          "id": "deepseek--v1",
          "label": "Anthropic Messages",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.deepseek.com/anthropic",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L1315-L1333",
            "zcodeProviderPresets.ts#L135-L163"
          ]
        },
        {
          "id": "deepseek--v2",
          "label": "Anthropic Bearer",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.deepseek.com/anthropic",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "defaultModel": "deepseek-flash",
          "sourceRefs": [
            "claudeProviderPresets.ts#L1294-L1312"
          ]
        },
        {
          "id": "deepseek--v3",
          "label": "OpenAI Chat · 完整根",
          "protocol": "openai_chat",
          "baseUrl": "https://api.deepseek.com/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "deepseek-flash",
          "sourceRefs": [
            "codebuddyProviderPresets.ts#L63-L81",
            "piProviderPresets.ts#L1431-L1451",
            "dshProviderPresets.ts#L126-L141",
            "openclawProviderPresets.ts#L3098-L3134",
            "opencodeProviderPresets.ts#L2492-L2522"
          ]
        },
        {
          "id": "deepseek--v4",
          "label": "OpenAI Responses · 完整根",
          "protocol": "openai_responses",
          "baseUrl": "https://api.deepseek.com",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "deepseek-flash",
          "sourceRefs": [
            "codexProviderPresets.ts#L1811-L1844"
          ]
        },
        {
          "id": "deepseek--v5",
          "label": "OpenAI Chat",
          "protocol": "openai_chat",
          "baseUrl": "https://api.deepseek.com",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "deepseek-flash",
          "sourceRefs": [
            "hermesProviderPresets.ts#L1718-L1742"
          ]
        }
      ],
      "restrictedEntries": [
        {
          "id": "deepseek--r1",
          "label": "DeepSeek",
          "category": "oauth",
          "reason": "依赖产品登录或托管 OAuth，当前不支持直接 API Key 预设，请使用对应官方登录方式。",
          "sourceRefs": [
            "dshProviderPresets.ts#L126-L141"
          ]
        }
      ]
    },
    {
      "id": "digitalocean",
      "name": "DigitalOcean",
      "aliases": [
        "digital",
        "do",
        "gradient",
        "ocean",
        "www.digitalocean.com",
        "inference.do-ai.run"
      ],
      "tags": [
        "cloud_provider"
      ],
      "variants": [
        {
          "id": "digitalocean--v1",
          "label": "Anthropic Messages",
          "protocol": "anthropic_messages",
          "baseUrl": "https://inference.do-ai.run",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L2244-L2279"
          ]
        },
        {
          "id": "digitalocean--v2",
          "label": "Anthropic Bearer",
          "protocol": "anthropic_messages",
          "baseUrl": "https://inference.do-ai.run",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "sourceRefs": [
            "claudeProviderPresets.ts#L2570-L2598"
          ]
        },
        {
          "id": "digitalocean--v3",
          "label": "OpenAI Responses · 完整根",
          "protocol": "openai_responses",
          "baseUrl": "https://inference.do-ai.run/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "openai-gpt-6-1-sol",
          "sourceRefs": [
            "codexProviderPresets.ts#L4305-L4361"
          ]
        },
        {
          "id": "digitalocean--v4",
          "label": "OpenAI Chat · 完整根",
          "protocol": "openai_chat",
          "baseUrl": "https://inference.do-ai.run/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "glm-5.3",
          "sourceRefs": [
            "piProviderPresets.ts#L2583-L2614",
            "hermesProviderPresets.ts#L3137-L3173",
            "openclawProviderPresets.ts#L5765-L5836"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "dmxapi",
      "name": "DMXAPI",
      "aliases": [
        "www.dmxapi.cn"
      ],
      "tags": [
        "aggregator"
      ],
      "variants": [
        {
          "id": "dmxapi--v1",
          "label": "Anthropic Messages",
          "protocol": "anthropic_messages",
          "baseUrl": "https://www.dmxapi.cn",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L1081-L1094",
            "piProviderPresets.ts#L1258-L1274",
            "openclawProviderPresets.ts#L2685-L2716"
          ]
        },
        {
          "id": "dmxapi--v2",
          "label": "Anthropic Bearer",
          "protocol": "anthropic_messages",
          "baseUrl": "https://www.dmxapi.cn",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "sourceRefs": [
            "claudeProviderPresets.ts#L1090-L1106"
          ]
        },
        {
          "id": "dmxapi--v3",
          "label": "OpenAI Responses · 完整根",
          "protocol": "openai_responses",
          "baseUrl": "https://www.dmxapi.cn/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "gpt-6.1-sol",
          "sourceRefs": [
            "codexProviderPresets.ts#L1574-L1588"
          ]
        },
        {
          "id": "dmxapi--v4",
          "label": "Gemini",
          "protocol": "gemini",
          "baseUrl": "https://www.dmxapi.cn",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "gemini-3.8-flash",
          "sourceRefs": [
            "geminiProviderPresets.ts#L734-L754"
          ]
        },
        {
          "id": "dmxapi--v5",
          "label": "OpenAI Chat · 完整根",
          "protocol": "openai_chat",
          "baseUrl": "https://www.dmxapi.cn/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "gpt-6.1-sol",
          "sourceRefs": [
            "hermesProviderPresets.ts#L1428-L1446"
          ]
        },
        {
          "id": "dmxapi--v6",
          "label": "Anthropic Messages · 完整根",
          "protocol": "anthropic_messages",
          "baseUrl": "https://www.dmxapi.cn/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "opencodeProviderPresets.ts#L2160-L2185"
          ]
        },
        {
          "id": "dmxapi--v7",
          "label": "OpenAI Responses · 完整根 · grok-4.7",
          "protocol": "openai_responses",
          "baseUrl": "https://www.dmxapi.cn/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "grok-4.7",
          "sourceRefs": [
            "grokBuildProviderPresets.ts#L568-L578"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "e-flowcode",
      "name": "E-FlowCode",
      "aliases": [
        "e-flowcode.cc"
      ],
      "tags": [
        "third_party"
      ],
      "variants": [
        {
          "id": "e-flowcode--v1",
          "label": "Anthropic Messages",
          "protocol": "anthropic_messages",
          "baseUrl": "https://e-flowcode.cc",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "claude-opus-5-5",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L1914-L1926",
            "hermesProviderPresets.ts#L2504-L2521"
          ]
        },
        {
          "id": "e-flowcode--v2",
          "label": "Anthropic Bearer",
          "protocol": "anthropic_messages",
          "baseUrl": "https://e-flowcode.cc",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "sourceRefs": [
            "claudeProviderPresets.ts#L2106-L2121"
          ]
        },
        {
          "id": "e-flowcode--v3",
          "label": "OpenAI Responses · 完整根",
          "protocol": "openai_responses",
          "baseUrl": "https://e-flowcode.cc/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "gpt-6.1-sol",
          "sourceRefs": [
            "codexProviderPresets.ts#L4712-L4734",
            "piProviderPresets.ts#L2703-L2718",
            "opencodeProviderPresets.ts#L4043-L4065"
          ]
        },
        {
          "id": "e-flowcode--v4",
          "label": "Gemini",
          "protocol": "gemini",
          "baseUrl": "https://e-flowcode.cc",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "gemini-3.8-flash",
          "sourceRefs": [
            "geminiProviderPresets.ts#L909-L943"
          ]
        },
        {
          "id": "e-flowcode--v5",
          "label": "OpenAI Responses · 完整根 · grok-4.7",
          "protocol": "openai_responses",
          "baseUrl": "https://e-flowcode.cc/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "grok-4.7",
          "sourceRefs": [
            "grokBuildProviderPresets.ts#L686-L696"
          ]
        }
      ],
      "restrictedEntries": [
        {
          "id": "e-flowcode--r1",
          "label": "E-FlowCode (openclaw)",
          "category": "adapter_required",
          "endpointTemplate": "https://e-flowcode.cc/v1",
          "reason": "依赖自定义请求头(User-Agent)，无法直接按标准静态 API Key 模板映射，请改用同厂标准静态 Key 变体或自定义配置。",
          "sourceRefs": [
            "openclawProviderPresets.ts#L6187-L6221"
          ]
        }
      ]
    },
    {
      "id": "fastaitoken",
      "name": "FastAIToken",
      "aliases": [
        "www.fastaitoken.com"
      ],
      "tags": [
        "aggregator"
      ],
      "variants": [
        {
          "id": "fastaitoken--v1",
          "label": "Anthropic Messages",
          "protocol": "anthropic_messages",
          "baseUrl": "https://www.fastaitoken.com",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L1160-L1173"
          ]
        },
        {
          "id": "fastaitoken--v2",
          "label": "Anthropic Bearer",
          "protocol": "anthropic_messages",
          "baseUrl": "https://www.fastaitoken.com",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "sourceRefs": [
            "claudeProviderPresets.ts#L1182-L1198"
          ]
        },
        {
          "id": "fastaitoken--v3",
          "label": "OpenAI Responses · 完整根",
          "protocol": "openai_responses",
          "baseUrl": "https://www.fastaitoken.com/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "gpt-6.1-sol",
          "sourceRefs": [
            "codexProviderPresets.ts#L1661-L1678",
            "piProviderPresets.ts#L1356-L1374",
            "hermesProviderPresets.ts#L1556-L1576",
            "openclawProviderPresets.ts#L2904-L2942",
            "opencodeProviderPresets.ts#L2352-L2386"
          ]
        },
        {
          "id": "fastaitoken--v4",
          "label": "Gemini",
          "protocol": "gemini",
          "baseUrl": "https://www.fastaitoken.com",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "gemini-3.8-flash",
          "sourceRefs": [
            "geminiProviderPresets.ts#L863-L883"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "fennoai",
      "name": "FennoAI",
      "aliases": [
        "api.fenno.ai"
      ],
      "tags": [
        "aggregator"
      ],
      "variants": [
        {
          "id": "fennoai--v1",
          "label": "Anthropic Messages",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.fenno.ai",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L390-L403"
          ]
        },
        {
          "id": "fennoai--v2",
          "label": "Anthropic Bearer",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.fenno.ai",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "sourceRefs": [
            "claudeProviderPresets.ts#L347-L362"
          ]
        },
        {
          "id": "fennoai--v3",
          "label": "OpenAI Responses",
          "protocol": "openai_responses",
          "baseUrl": "https://api.fenno.ai",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "gpt-6.1-sol",
          "sourceRefs": [
            "codexProviderPresets.ts#L641-L657"
          ]
        },
        {
          "id": "fennoai--v4",
          "label": "OpenAI Chat · 完整根",
          "protocol": "openai_chat",
          "baseUrl": "https://api.fenno.ai/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "gpt-6.1-sol",
          "sourceRefs": [
            "piProviderPresets.ts#L526-L543",
            "hermesProviderPresets.ts#L492-L511",
            "openclawProviderPresets.ts#L995-L1025",
            "opencodeProviderPresets.ts#L970-L996"
          ]
        },
        {
          "id": "fennoai--v5",
          "label": "Gemini",
          "protocol": "gemini",
          "baseUrl": "https://api.fenno.ai",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "gemini-3-flash-preview",
          "sourceRefs": [
            "geminiProviderPresets.ts#L182-L203"
          ]
        },
        {
          "id": "fennoai--v6",
          "label": "OpenAI Responses · grok-4.7",
          "protocol": "openai_responses",
          "baseUrl": "https://api.fenno.ai",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "grok-4.7",
          "sourceRefs": [
            "grokBuildProviderPresets.ts#L180-L192"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "fireworks-ai",
      "name": "Fireworks AI",
      "aliases": [
        "fireworks.ai",
        "api.fireworks.ai"
      ],
      "tags": [
        "cloud_provider"
      ],
      "variants": [
        {
          "id": "fireworks-ai--v1",
          "label": "Anthropic Messages",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.fireworks.ai/inference",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L2329-L2351"
          ]
        },
        {
          "id": "fireworks-ai--v2",
          "label": "Anthropic Bearer",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.fireworks.ai/inference",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "defaultModel": "accounts/fireworks/models/glm-5p3",
          "sourceRefs": [
            "claudeProviderPresets.ts#L2676-L2709"
          ]
        },
        {
          "id": "fireworks-ai--v3",
          "label": "OpenAI Responses · 完整根",
          "protocol": "openai_responses",
          "baseUrl": "https://api.fireworks.ai/inference/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "accounts/fireworks/models/glm-5p3",
          "sourceRefs": [
            "codexProviderPresets.ts#L4427-L4490"
          ]
        },
        {
          "id": "fireworks-ai--v4",
          "label": "OpenAI Chat · 完整根",
          "protocol": "openai_chat",
          "baseUrl": "https://api.fireworks.ai/inference/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "accounts/fireworks/models/glm-5p3",
          "sourceRefs": [
            "hermesProviderPresets.ts#L3224-L3276",
            "openclawProviderPresets.ts#L5950-L6030"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "fluxa-token-plan",
      "name": "FluxA Token Plan",
      "aliases": [
        "agentmarket.fluxapay.xyz",
        "api.baiduqianfan.ai"
      ],
      "tags": [
        "aggregator"
      ],
      "variants": [
        {
          "id": "fluxa-token-plan--v1",
          "label": "Anthropic Messages",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.baiduqianfan.ai/anthropic/tokenplan/team",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L495-L525"
          ]
        },
        {
          "id": "fluxa-token-plan--v2",
          "label": "Anthropic Bearer",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.baiduqianfan.ai/anthropic/tokenplan/team",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "defaultModel": "deepseek-v4.1-flash",
          "sourceRefs": [
            "claudeProviderPresets.ts#L456-L487"
          ]
        },
        {
          "id": "fluxa-token-plan--v3",
          "label": "OpenAI Chat · 完整根",
          "protocol": "openai_chat",
          "baseUrl": "https://api.baiduqianfan.ai/v2/tokenplan/team",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "deepseek-v4.1-flash",
          "sourceRefs": [
            "codexProviderPresets.ts#L783-L873",
            "piProviderPresets.ts#L665-L692",
            "hermesProviderPresets.ts#L629-L666",
            "openclawProviderPresets.ts#L1238-L1330",
            "opencodeProviderPresets.ts#L1165-L1211"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "genesis",
      "name": "Genesis",
      "aliases": [
        "genesis.moi.matrixorigin.cn",
        "token.moi.matrixorigin.cn"
      ],
      "tags": [
        "aggregator"
      ],
      "variants": [
        {
          "id": "genesis--v1",
          "label": "OpenAI Chat",
          "protocol": "openai_chat",
          "baseUrl": "https://token.moi.matrixorigin.cn",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "kimi-k3",
          "sourceRefs": [
            "claudeProviderPresets.ts#L3262-L3286"
          ]
        },
        {
          "id": "genesis--v2",
          "label": "OpenAI Responses · 完整根",
          "protocol": "openai_responses",
          "baseUrl": "https://token.moi.matrixorigin.cn/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "kimi-k3",
          "sourceRefs": [
            "codexProviderPresets.ts#L4667-L4684"
          ]
        },
        {
          "id": "genesis--v3",
          "label": "OpenAI Chat · 完整根",
          "protocol": "openai_chat",
          "baseUrl": "https://token.moi.matrixorigin.cn/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "piProviderPresets.ts#L1967-L1988"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "github-copilot",
      "name": "GitHub Copilot",
      "aliases": [
        "copilot",
        "github.com",
        "api.githubcopilot.com"
      ],
      "tags": [
        "official",
        "third_party"
      ],
      "variants": [],
      "restrictedEntries": [
        {
          "id": "github-copilot--r1",
          "label": "GitHub Copilot",
          "category": "oauth",
          "endpointTemplate": "https://api.githubcopilot.com",
          "reason": "依赖产品登录或托管 OAuth，当前 PCC 暂不支持 GitHub Copilot OAuth 登录，请改用对应官方登录方式或静态 API Key 变体。",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L1258-L1274",
            "claudeProviderPresets.ts#L2797-L2815",
            "codexProviderPresets.ts#L226-L282"
          ]
        },
        {
          "id": "github-copilot--r3",
          "label": "GitHub Copilot",
          "category": "oauth",
          "reason": "依赖产品登录或托管 OAuth，当前 PCC 暂不支持 GitHub Copilot OAuth 登录，请改用对应官方登录方式或静态 API Key 变体。",
          "sourceRefs": [
            "copilotProviderPresets.ts#L32-L49"
          ]
        }
      ]
    },
    {
      "id": "google-gemini",
      "name": "Google Gemini",
      "aliases": [
        "Antigravity",
        "Antigravity Official",
        "Gemini API",
        "Gemini CLI",
        "Gemini Native",
        "google",
        "Google AI Studio",
        "Google Official",
        "谷歌",
        "Gemini",
        "Google",
        "ai.google.dev",
        "generativelanguage.googleapis.com"
      ],
      "tags": [
        "official",
        "third_party"
      ],
      "variants": [
        {
          "id": "google-gemini--v1",
          "label": "Gemini",
          "protocol": "gemini",
          "baseUrl": "https://generativelanguage.googleapis.com",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "gemini-3.8-flash",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L1240-L1257",
            "claudeProviderPresets.ts#L1273-L1293"
          ]
        },
        {
          "id": "google-gemini--v2",
          "label": "OpenAI Chat · 完整根",
          "protocol": "openai_chat",
          "baseUrl": "https://generativelanguage.googleapis.com/v1beta/openai",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "gemini-4-carbon",
          "sourceRefs": [
            "codexProviderPresets.ts#L1811-L1861"
          ]
        }
      ],
      "restrictedEntries": [
        {
          "id": "google-gemini--r1",
          "label": "Google Official",
          "category": "oauth",
          "reason": "依赖产品登录或托管 OAuth，当前不支持直接 API Key 预设，请使用对应官方登录方式。",
          "sourceRefs": [
            "geminiProviderPresets.ts#L37-L54"
          ]
        },
        {
          "id": "google-gemini--r2",
          "label": "Antigravity Official",
          "category": "oauth",
          "oauthProvider": "antigravity",
          "reason": "依赖产品登录或托管 OAuth，请使用内置 antigravity OAuth 登录入口。",
          "sourceRefs": [
            "https://github.com/farion1231/cc-switch/releases/tag/v4.0.46"
          ]
        }
      ]
    },
    {
      "id": "grooroute-pro",
      "name": "GrooRoute Pro",
      "aliases": [
        "grooroute.pro"
      ],
      "tags": [
        "aggregator"
      ],
      "variants": [
        {
          "id": "grooroute-pro--v1",
          "label": "Anthropic Messages",
          "protocol": "anthropic_messages",
          "baseUrl": "https://grooroute.pro",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "claude-opus-5-5",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L436-L454",
            "piProviderPresets.ts#L578-L594",
            "hermesProviderPresets.ts#L557-L575",
            "openclawProviderPresets.ts#L1091-L1122"
          ]
        },
        {
          "id": "grooroute-pro--v2",
          "label": "Anthropic Bearer",
          "protocol": "anthropic_messages",
          "baseUrl": "https://grooroute.pro",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "sourceRefs": [
            "claudeProviderPresets.ts#L394-L410"
          ]
        },
        {
          "id": "grooroute-pro--v3",
          "label": "OpenAI Responses · 完整根",
          "protocol": "openai_responses",
          "baseUrl": "https://grooroute.pro/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "gpt-6.1-sol",
          "sourceRefs": [
            "codexProviderPresets.ts#L689-L707"
          ]
        },
        {
          "id": "grooroute-pro--v4",
          "label": "Gemini",
          "protocol": "gemini",
          "baseUrl": "https://grooroute.pro",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "gemini-3.8-flash",
          "sourceRefs": [
            "geminiProviderPresets.ts#L243-L263"
          ]
        },
        {
          "id": "grooroute-pro--v5",
          "label": "Anthropic Messages · 完整根",
          "protocol": "anthropic_messages",
          "baseUrl": "https://grooroute.pro/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "opencodeProviderPresets.ts#L1049-L1074"
          ]
        },
        {
          "id": "grooroute-pro--v6",
          "label": "OpenAI Responses · 完整根 · grok-4.7",
          "protocol": "openai_responses",
          "baseUrl": "https://grooroute.pro/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "grok-4.7",
          "sourceRefs": [
            "grokBuildProviderPresets.ts#L216-L230"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "groq",
      "name": "Groq",
      "aliases": [
        "groq.com",
        "api.groq.com"
      ],
      "tags": [
        "aggregator"
      ],
      "variants": [
        {
          "id": "groq--v1",
          "label": "OpenAI Chat · 完整根",
          "protocol": "openai_chat",
          "baseUrl": "https://api.groq.com/openai/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "openai/gpt-oss-120b",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L2208-L2226",
            "claudeProviderPresets.ts#L2508-L2538",
            "codexProviderPresets.ts#L4207-L4258",
            "piProviderPresets.ts#L2516-L2544",
            "hermesProviderPresets.ts#L3082-L3112",
            "openclawProviderPresets.ts#L5664-L5713"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "hao-ai",
      "name": "hao.ai",
      "aliases": [
        "api.hao.ai"
      ],
      "tags": [
        "aggregator"
      ],
      "variants": [
        {
          "id": "hao-ai--v1",
          "label": "Anthropic Messages",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.hao.ai/anthropic",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "anthropic/claude-opus-5-5",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L358-L376",
            "piProviderPresets.ts#L485-L508",
            "hermesProviderPresets.ts#L440-L469",
            "openclawProviderPresets.ts#L915-L963"
          ]
        },
        {
          "id": "hao-ai--v2",
          "label": "Anthropic Bearer",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.hao.ai/anthropic",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "sourceRefs": [
            "claudeProviderPresets.ts#L313-L331"
          ]
        },
        {
          "id": "hao-ai--v3",
          "label": "OpenAI Responses · 完整根",
          "protocol": "openai_responses",
          "baseUrl": "https://api.hao.ai/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "openai/gpt-5.6-sol",
          "sourceRefs": [
            "codexProviderPresets.ts#L609-L625"
          ]
        },
        {
          "id": "hao-ai--v4",
          "label": "Gemini",
          "protocol": "gemini",
          "baseUrl": "https://api.hao.ai/gemini",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "gemini-3.8-flash",
          "sourceRefs": [
            "geminiProviderPresets.ts#L140-L160"
          ]
        },
        {
          "id": "hao-ai--v5",
          "label": "OpenAI Responses · 完整根",
          "protocol": "openai_responses",
          "baseUrl": "https://api.hao.ai/x-ai/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "x-ai/grok-4.7",
          "sourceRefs": [
            "grokBuildProviderPresets.ts#L164-L179"
          ]
        },
        {
          "id": "hao-ai--v6",
          "label": "Anthropic Messages · 完整根",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.hao.ai/anthropic/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "opencodeProviderPresets.ts#L905-L943"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "hugging-face",
      "name": "Hugging Face",
      "aliases": [
        "hf",
        "huggingface",
        "抱抱脸",
        "huggingface.co",
        "router.huggingface.co"
      ],
      "tags": [
        "aggregator"
      ],
      "variants": [
        {
          "id": "hugging-face--v1",
          "label": "Anthropic Messages",
          "protocol": "anthropic_messages",
          "baseUrl": "https://router.huggingface.co",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L2280-L2302"
          ]
        },
        {
          "id": "hugging-face--v2",
          "label": "Anthropic Bearer",
          "protocol": "anthropic_messages",
          "baseUrl": "https://router.huggingface.co",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "defaultModel": "zai-org/GLM-5.3:baseten",
          "sourceRefs": [
            "claudeProviderPresets.ts#L2599-L2630"
          ]
        },
        {
          "id": "hugging-face--v3",
          "label": "OpenAI Chat · 完整根",
          "protocol": "openai_chat",
          "baseUrl": "https://router.huggingface.co/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "zai-org/GLM-5.3:baseten",
          "sourceRefs": [
            "codexProviderPresets.ts#L4362-L4426",
            "piProviderPresets.ts#L2615-L2647",
            "hermesProviderPresets.ts#L3174-L3223",
            "openclawProviderPresets.ts#L5837-L5907"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "ikuncode",
      "name": "IKunCode",
      "aliases": [
        "api.ikuncode.ai"
      ],
      "tags": [
        "aggregator"
      ],
      "variants": [
        {
          "id": "ikuncode--v1",
          "label": "Anthropic Messages",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.ikuncode.ai",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "claude-opus-5-5",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L2541-L2557",
            "piProviderPresets.ts#L3196-L3210",
            "hermesProviderPresets.ts#L3503-L3519",
            "openclawProviderPresets.ts#L6470-L6500"
          ]
        },
        {
          "id": "ikuncode--v2",
          "label": "Anthropic Bearer",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.ikuncode.ai",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "sourceRefs": [
            "claudeProviderPresets.ts#L3162-L3175"
          ]
        },
        {
          "id": "ikuncode--v3",
          "label": "OpenAI Responses · 完整根",
          "protocol": "openai_responses",
          "baseUrl": "https://api.ikuncode.ai/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "gpt-6.1-sol",
          "sourceRefs": [
            "codexProviderPresets.ts#L4986-L5002"
          ]
        },
        {
          "id": "ikuncode--v4",
          "label": "Gemini",
          "protocol": "gemini",
          "baseUrl": "https://api.ikuncode.ai",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "gemini-4-argon",
          "sourceRefs": [
            "geminiProviderPresets.ts#L1037-L1053"
          ]
        },
        {
          "id": "ikuncode--v5",
          "label": "Anthropic Messages · 完整根",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.ikuncode.ai/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "opencodeProviderPresets.ts#L4405-L4428"
          ]
        },
        {
          "id": "ikuncode--v6",
          "label": "OpenAI Responses · 完整根 · grok-4.7",
          "protocol": "openai_responses",
          "baseUrl": "https://api.ikuncode.ai/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "grok-4.7",
          "sourceRefs": [
            "grokBuildProviderPresets.ts#L752-L764"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "jiekou-ai",
      "name": "JieKou AI",
      "aliases": [
        "jiekou.ai",
        "api.jiekou.ai"
      ],
      "tags": [
        "aggregator"
      ],
      "variants": [
        {
          "id": "jiekou-ai--v1",
          "label": "Anthropic Messages",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.jiekou.ai/anthropic",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L2459-L2477"
          ]
        },
        {
          "id": "jiekou-ai--v2",
          "label": "Anthropic Bearer",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.jiekou.ai/anthropic",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "defaultModel": "claude-fable-5-1",
          "sourceRefs": [
            "claudeProviderPresets.ts#L3045-L3066"
          ]
        },
        {
          "id": "jiekou-ai--v3",
          "label": "OpenAI Chat · 完整根",
          "protocol": "openai_chat",
          "baseUrl": "https://api.jiekou.ai/openai/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "claude-fable-5-1",
          "sourceRefs": [
            "codexProviderPresets.ts#L4783-L4806",
            "hermesProviderPresets.ts#L3429-L3467",
            "openclawProviderPresets.ts#L6255-L6319",
            "opencodeProviderPresets.ts#L4265-L4289"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "kimi",
      "name": "Kimi",
      "aliases": [
        "Kimi Code",
        "Kimi For Coding",
        "Kimi For Coding Global",
        "Kimi Global",
        "Kimi Official",
        "moonshot",
        "Moonshot AI",
        "月之暗面",
        "Moonshot",
        "platform.kimi.com",
        "api.moonshot.cn",
        "platform.kimi.ai",
        "api.moonshot.ai",
        "www.kimi.com",
        "api.kimi.com",
        "www.kimi.ai",
        "api.kimi.ai"
      ],
      "tags": [
        "cn_official",
        "official"
      ],
      "variants": [
        {
          "id": "kimi--v1",
          "label": "国内 · payg · Anthropic Messages",
          "region": "cn",
          "plan": "payg",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.moonshot.cn/anthropic",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L201-L223"
          ]
        },
        {
          "id": "kimi--v2",
          "label": "国内 · payg · Anthropic Bearer",
          "region": "cn",
          "plan": "payg",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.moonshot.cn/anthropic",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "defaultModel": "kimi-k3.1-pro",
          "sourceRefs": [
            "claudeProviderPresets.ts#L116-L140"
          ]
        },
        {
          "id": "kimi--v3",
          "label": "国际 · payg · Anthropic Messages",
          "region": "intl",
          "plan": "payg",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.moonshot.ai/anthropic",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L225-L246"
          ]
        },
        {
          "id": "kimi--v4",
          "label": "国际 · payg · Anthropic Bearer",
          "region": "intl",
          "plan": "payg",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.moonshot.ai/anthropic",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "defaultModel": "kimi-k3.1-pro",
          "sourceRefs": [
            "claudeProviderPresets.ts#L142-L165"
          ]
        },
        {
          "id": "kimi--v5",
          "label": "国内 · coding · Anthropic Messages",
          "region": "cn",
          "plan": "coding",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.kimi.com/coding",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "kimi-for-coding",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L247-L261",
            "piProviderPresets.ts#L135-L139",
            "hermesProviderPresets.ts#L328-L348"
          ]
        },
        {
          "id": "kimi--v6",
          "label": "国内 · coding · Anthropic Bearer",
          "region": "cn",
          "plan": "coding",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.kimi.com/coding",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "defaultModel": "kimi-for-coding",
          "sourceRefs": [
            "claudeProviderPresets.ts#L166-L192"
          ]
        },
        {
          "id": "kimi--v7",
          "label": "国际 · coding · Anthropic Messages",
          "region": "intl",
          "plan": "coding",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.kimi.ai/coding",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "kimi-for-coding",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L263-L276",
            "piProviderPresets.ts#L414-L432",
            "hermesProviderPresets.ts#L350-L369"
          ]
        },
        {
          "id": "kimi--v8",
          "label": "国际 · coding · Anthropic Bearer",
          "region": "intl",
          "plan": "coding",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.kimi.ai/coding",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "defaultModel": "kimi-for-coding",
          "sourceRefs": [
            "claudeProviderPresets.ts#L193-L214"
          ]
        },
        {
          "id": "kimi--v9",
          "label": "国内 · payg · OpenAI Responses · 完整根",
          "region": "cn",
          "plan": "payg",
          "protocol": "openai_responses",
          "baseUrl": "https://api.moonshot.cn/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "kimi-k3",
          "sourceRefs": [
            "codexProviderPresets.ts#L284-L348"
          ]
        },
        {
          "id": "kimi--v10",
          "label": "国际 · payg · OpenAI Responses · 完整根",
          "region": "intl",
          "plan": "payg",
          "protocol": "openai_responses",
          "baseUrl": "https://api.moonshot.ai/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "kimi-k3",
          "sourceRefs": [
            "codexProviderPresets.ts#L351-L387"
          ]
        },
        {
          "id": "kimi--v11",
          "label": "国内 · coding · OpenAI Responses · 完整根",
          "region": "cn",
          "plan": "coding",
          "protocol": "openai_responses",
          "baseUrl": "https://api.kimi.com/coding/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "kimi-for-coding",
          "sourceRefs": [
            "codexProviderPresets.ts#L388-L454"
          ]
        },
        {
          "id": "kimi--v12",
          "label": "国际 · coding · OpenAI Responses · 完整根",
          "region": "intl",
          "plan": "coding",
          "protocol": "openai_responses",
          "baseUrl": "https://api.kimi.ai/coding/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "kimi-for-coding",
          "sourceRefs": [
            "codexProviderPresets.ts#L457-L508"
          ]
        },
        {
          "id": "kimi--v13",
          "label": "国内 · payg · OpenAI Chat · 完整根",
          "region": "cn",
          "plan": "payg",
          "protocol": "openai_chat",
          "baseUrl": "https://api.moonshot.cn/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "kimi-k3.1-pro",
          "sourceRefs": [
            "piProviderPresets.ts#L349-L370",
            "hermesProviderPresets.ts#L278-L302",
            "openclawProviderPresets.ts#L678-L714",
            "opencodeProviderPresets.ts#L662-L698"
          ]
        },
        {
          "id": "kimi--v14",
          "label": "国际 · payg · OpenAI Chat · 完整根",
          "region": "intl",
          "plan": "payg",
          "protocol": "openai_chat",
          "baseUrl": "https://api.moonshot.ai/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "kimi-k3.1-pro",
          "sourceRefs": [
            "piProviderPresets.ts#L372-L392",
            "hermesProviderPresets.ts#L304-L327",
            "openclawProviderPresets.ts#L716-L751",
            "opencodeProviderPresets.ts#L700-L735"
          ]
        },
        {
          "id": "kimi--v15",
          "label": "国内 · coding · OpenAI Chat · 完整根",
          "region": "cn",
          "plan": "coding",
          "protocol": "openai_chat",
          "baseUrl": "https://api.kimi.com/coding/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "openclawProviderPresets.ts#L187-L192"
          ]
        },
        {
          "id": "kimi--v16",
          "label": "国际 · coding · OpenAI Chat · 完整根",
          "region": "intl",
          "plan": "coding",
          "protocol": "openai_chat",
          "baseUrl": "https://api.kimi.ai/coding/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "openclawProviderPresets.ts#L788-L821"
          ]
        },
        {
          "id": "kimi--v17",
          "label": "国内 · coding · Anthropic Messages · 完整根",
          "region": "cn",
          "plan": "coding",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.kimi.com/coding/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "opencodeProviderPresets.ts#L354-L354"
          ]
        },
        {
          "id": "kimi--v18",
          "label": "国际 · coding · Anthropic Messages · 完整根",
          "region": "intl",
          "plan": "coding",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.kimi.ai/coding/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "opencodeProviderPresets.ts#L772-L805"
          ]
        }
      ],
      "restrictedEntries": [
        {
          "id": "kimi--r1",
          "label": "Kimi Official",
          "category": "oauth",
          "reason": "依赖产品登录或托管 OAuth，当前不支持直接 API Key 预设，请使用对应官方登录方式。",
          "sourceRefs": [
            "https://github.com/farion1231/cc-switch/blob/v4.0.46/src/config/kimiProviderPresets.ts"
          ]
        },
        {
          "id": "kimi--r2",
          "label": "Kimi",
          "category": "adapter_required",
          "endpointTemplate": "https://api.moonshot.cn/v1",
          "reason": "缺少端点或无法确定 PCC 线协议，需补证或用户自填。",
          "sourceRefs": [
            "piProviderPresets.ts#L349-L370"
          ]
        },
        {
          "id": "kimi--r3",
          "label": "Kimi Global",
          "category": "adapter_required",
          "endpointTemplate": "https://api.moonshot.ai/v1",
          "reason": "缺少端点或无法确定 PCC 线协议，需补证或用户自填。",
          "sourceRefs": [
            "piProviderPresets.ts#L372-L392"
          ]
        },
        {
          "id": "kimi--r4",
          "label": "Kimi For Coding",
          "category": "adapter_required",
          "endpointTemplate": "https://api.kimi.com/coding/v1",
          "reason": "缺少端点或无法确定 PCC 线协议，需补证或用户自填。",
          "sourceRefs": [
            "piProviderPresets.ts#L135-L139"
          ]
        },
        {
          "id": "kimi--r5",
          "label": "Kimi For Coding Global",
          "category": "adapter_required",
          "endpointTemplate": "https://api.kimi.ai/coding/v1",
          "reason": "缺少端点或无法确定 PCC 线协议，需补证或用户自填。",
          "sourceRefs": [
            "piProviderPresets.ts#L414-L432"
          ]
        }
      ]
    },
    {
      "id": "llama-cpp",
      "name": "llama.cpp",
      "aliases": [
        "ggml",
        "gguf",
        "llama-server",
        "llamacpp",
        "github.com",
        "127.0.0.1"
      ],
      "tags": [
        "local"
      ],
      "variants": [],
      "restrictedEntries": [
        {
          "id": "llama-cpp--r1",
          "label": "llama.cpp (anthropic_messages)",
          "category": "adapter_required",
          "endpointTemplate": "http://127.0.0.1:9931",
          "reason": "本地或自托管实例（host/端口/可选密钥因部署而异），请核对本地地址后使用自定义模式填写。",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L2050-L2071",
            "claudeProviderPresets.ts#L2292-L2327"
          ]
        },
        {
          "id": "llama-cpp--r2",
          "label": "llama.cpp (openai_responses)",
          "category": "adapter_required",
          "endpointTemplate": "http://127.0.0.1:9931/v1",
          "reason": "本地或自托管实例（host/端口/可选密钥因部署而异），请核对本地地址后使用自定义模式填写。",
          "sourceRefs": [
            "codexProviderPresets.ts#L3753-L3797",
            "hermesProviderPresets.ts#L2753-L2788",
            "openclawProviderPresets.ts#L5116-L5167",
            "opencodeProviderPresets.ts#L4162-L4198"
          ]
        }
      ]
    },
    {
      "id": "lm-studio",
      "name": "LM Studio",
      "aliases": [
        "本地 LM Studio",
        "lmstudio",
        "lmstudio.ai",
        "localhost"
      ],
      "tags": [
        "local"
      ],
      "variants": [
        {
          "id": "lm-studio--v1",
          "label": "Anthropic Messages · 本机无凭据",
          "protocol": "anthropic_messages",
          "baseUrl": "http://localhost:1234",
          "pathMode": "legacy",
          "credentialMode": "loopback-none",
          "defaultModel": "openai/gpt-oss-20b",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L2030-L2049",
            "claudeProviderPresets.ts#L2259-L2291"
          ]
        },
        {
          "id": "lm-studio--v2",
          "label": "OpenAI Responses · 本机无凭据",
          "protocol": "openai_responses",
          "baseUrl": "http://localhost:1234/v1",
          "pathMode": "base-relative",
          "credentialMode": "loopback-none",
          "defaultModel": "openai/gpt-oss-20b",
          "sourceRefs": [
            "codexProviderPresets.ts#L3711-L3752"
          ]
        },
        {
          "id": "lm-studio--v3",
          "label": "OpenAI Chat · 本机无凭据",
          "protocol": "openai_chat",
          "baseUrl": "http://localhost:1234/v1",
          "pathMode": "base-relative",
          "credentialMode": "loopback-none",
          "defaultModel": "openai/gpt-oss-20b",
          "sourceRefs": [
            "piProviderPresets.ts#L2220-L2250",
            "hermesProviderPresets.ts#L2723-L2752",
            "openclawProviderPresets.ts#L5073-L5115"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "longcat",
      "name": "Longcat",
      "aliases": [
        "LongCat",
        "美团",
        "longcat.chat",
        "api.longcat.chat"
      ],
      "tags": [
        "cn_official"
      ],
      "variants": [
        {
          "id": "longcat--v1",
          "label": "Anthropic Messages",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.longcat.chat/anthropic",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L1763-L1779"
          ]
        },
        {
          "id": "longcat--v2",
          "label": "Anthropic Bearer",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.longcat.chat/anthropic",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "defaultModel": "LongCat-2.0",
          "sourceRefs": [
            "claudeProviderPresets.ts#L1949-L1968"
          ]
        },
        {
          "id": "longcat--v3",
          "label": "OpenAI Chat · 完整根",
          "protocol": "openai_chat",
          "baseUrl": "https://api.longcat.chat/openai/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "LongCat-2.5-Preview",
          "sourceRefs": [
            "codebuddyProviderPresets.ts#L98-L113",
            "piProviderPresets.ts#L1721-L1740",
            "openclawProviderPresets.ts#L4256-L4298",
            "opencodeProviderPresets.ts#L3286-L3321"
          ]
        },
        {
          "id": "longcat--v4",
          "label": "OpenAI Responses · 完整根",
          "protocol": "openai_responses",
          "baseUrl": "https://api.longcat.chat/openai/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "LongCat-2.0",
          "sourceRefs": [
            "codexProviderPresets.ts#L3108-L3137"
          ]
        },
        {
          "id": "longcat--v5",
          "label": "OpenAI Chat · 完整根 · LongCat-2.0",
          "protocol": "openai_chat",
          "baseUrl": "https://api.longcat.chat/openai/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "LongCat-2.0",
          "sourceRefs": [
            "hermesProviderPresets.ts#L2342-L2359"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "meta-model-api",
      "name": "Meta Model API",
      "aliases": [
        "facebook",
        "muse",
        "dev.meta.ai",
        "api.meta.ai"
      ],
      "tags": [
        "cn_official"
      ],
      "variants": [
        {
          "id": "meta-model-api--v1",
          "label": "Anthropic Messages",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.meta.ai",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L2093-L2114"
          ]
        },
        {
          "id": "meta-model-api--v2",
          "label": "Anthropic Bearer",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.meta.ai",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "defaultModel": "muse-wonder-1.0",
          "sourceRefs": [
            "claudeProviderPresets.ts#L2363-L2395"
          ]
        },
        {
          "id": "meta-model-api--v3",
          "label": "OpenAI Responses · 完整根",
          "protocol": "openai_responses",
          "baseUrl": "https://api.meta.ai/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "muse-wonder-1.0",
          "sourceRefs": [
            "codexProviderPresets.ts#L3846-L3888"
          ]
        },
        {
          "id": "meta-model-api--v4",
          "label": "OpenAI Chat · 完整根",
          "protocol": "openai_chat",
          "baseUrl": "https://api.meta.ai/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "muse-wonder-1.0",
          "sourceRefs": [
            "piProviderPresets.ts#L2276-L2303",
            "hermesProviderPresets.ts#L2823-L2852",
            "openclawProviderPresets.ts#L5215-L5263"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "microsoft-foundry",
      "name": "Microsoft Foundry",
      "aliases": [
        "ai",
        "azure",
        "Azure AI Foundry",
        "claude",
        "foundry",
        "微软",
        "azure.microsoft.com"
      ],
      "tags": [
        "cloud_provider"
      ],
      "variants": [],
      "restrictedEntries": [
        {
          "id": "microsoft-foundry--r1",
          "label": "Microsoft Foundry (anthropic_messages)",
          "category": "needs_parameters",
          "endpointTemplate": "https://YOUR_RESOURCE_NAME.services.ai.azure.com/anthropic",
          "reason": "端点包含区域/资源/网关 ID 等占位参数，需补全实际端点后使用自定义模式保存。",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L2303-L2328",
            "piProviderPresets.ts#L2648-L2671",
            "openclawProviderPresets.ts#L5908-L5949"
          ]
        },
        {
          "id": "microsoft-foundry--r2",
          "label": "Microsoft Foundry (anthropic_messages)",
          "category": "needs_parameters",
          "endpointTemplate": "https://${AZURE_RESOURCE_NAME}.services.ai.azure.com/anthropic",
          "reason": "端点包含区域/资源/网关 ID 等占位参数，需补全实际端点后使用自定义模式保存。",
          "sourceRefs": [
            "claudeProviderPresets.ts#L2631-L2675"
          ]
        }
      ]
    },
    {
      "id": "micu",
      "name": "Micu",
      "aliases": [
        "www.micuapi.ai"
      ],
      "tags": [
        "aggregator",
        "third_party"
      ],
      "variants": [
        {
          "id": "micu--v1",
          "label": "Anthropic Messages",
          "protocol": "anthropic_messages",
          "baseUrl": "https://www.micuapi.ai",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "claude-opus-5-5",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L1017-L1031",
            "piProviderPresets.ts#L1186-L1203",
            "hermesProviderPresets.ts#L1348-L1367",
            "openclawProviderPresets.ts#L2555-L2585"
          ]
        },
        {
          "id": "micu--v2",
          "label": "Anthropic Bearer",
          "protocol": "anthropic_messages",
          "baseUrl": "https://www.micuapi.ai",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "sourceRefs": [
            "claudeProviderPresets.ts#L1018-L1034"
          ]
        },
        {
          "id": "micu--v3",
          "label": "OpenAI Responses · 完整根",
          "protocol": "openai_responses",
          "baseUrl": "https://www.micuapi.ai/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "gpt-6.1-sol",
          "sourceRefs": [
            "codexProviderPresets.ts#L1503-L1519"
          ]
        },
        {
          "id": "micu--v4",
          "label": "Gemini",
          "protocol": "gemini",
          "baseUrl": "https://www.micuapi.ai",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "gemini-3.8-flash",
          "sourceRefs": [
            "geminiProviderPresets.ts#L667-L688"
          ]
        },
        {
          "id": "micu--v5",
          "label": "Anthropic Messages · 完整根",
          "protocol": "anthropic_messages",
          "baseUrl": "https://www.micuapi.ai/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "opencodeProviderPresets.ts#L2005-L2040"
          ]
        },
        {
          "id": "micu--v6",
          "label": "OpenAI Responses · 完整根 · grok-4.7",
          "protocol": "openai_responses",
          "baseUrl": "https://www.micuapi.ai/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "grok-4.7",
          "sourceRefs": [
            "grokBuildProviderPresets.ts#L513-L525"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "minimax",
      "name": "MiniMax",
      "aliases": [
        "MiniMax en",
        "海螺",
        "platform.minimax.cn",
        "api.minimax.cn",
        "platform.minimax.io",
        "api.minimax.io",
        "platform.minimaxi.com",
        "api.minimaxi.com"
      ],
      "tags": [
        "cn_official"
      ],
      "variants": [
        {
          "id": "minimax--v1",
          "label": "国内 · Anthropic Messages",
          "region": "cn",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.minimax.cn/anthropic",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L1797-L1828"
          ]
        },
        {
          "id": "minimax--v2",
          "label": "国内 · Anthropic Bearer",
          "region": "cn",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.minimax.cn/anthropic",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "defaultModel": "MiniMax-M3.1-Flash",
          "sourceRefs": [
            "claudeProviderPresets.ts#L1988-L2013"
          ]
        },
        {
          "id": "minimax--v3",
          "label": "国际 · Anthropic Messages",
          "region": "intl",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.minimax.io/anthropic",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L1829-L1860"
          ]
        },
        {
          "id": "minimax--v4",
          "label": "国际 · Anthropic Bearer",
          "region": "intl",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.minimax.io/anthropic",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "defaultModel": "MiniMax-M3.1-Flash",
          "sourceRefs": [
            "claudeProviderPresets.ts#L2014-L2039"
          ]
        },
        {
          "id": "minimax--v5",
          "label": "国内 · OpenAI Responses · 完整根",
          "region": "cn",
          "protocol": "openai_responses",
          "baseUrl": "https://api.minimax.cn/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "MiniMax-M3.1-Flash",
          "sourceRefs": [
            "codexProviderPresets.ts#L3166-L3194"
          ]
        },
        {
          "id": "minimax--v6",
          "label": "国际 · OpenAI Responses · 完整根",
          "region": "intl",
          "protocol": "openai_responses",
          "baseUrl": "https://api.minimax.io/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "MiniMax-M3.1-Flash",
          "sourceRefs": [
            "codexProviderPresets.ts#L3195-L3223"
          ]
        },
        {
          "id": "minimax--v7",
          "label": "国内 · OpenAI Chat · 完整根",
          "region": "cn",
          "protocol": "openai_chat",
          "baseUrl": "https://api.minimax.cn/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "MiniMax-M3.1-Flash",
          "sourceRefs": [
            "piProviderPresets.ts#L1761-L1782",
            "hermesProviderPresets.ts#L2384-L2408",
            "openclawProviderPresets.ts#L4145-L4177",
            "opencodeProviderPresets.ts#L3358-L3388"
          ]
        },
        {
          "id": "minimax--v8",
          "label": "国际 · OpenAI Chat · 完整根",
          "region": "intl",
          "protocol": "openai_chat",
          "baseUrl": "https://api.minimax.io/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "MiniMax-M3.1-Flash",
          "sourceRefs": [
            "piProviderPresets.ts#L1783-L1804",
            "hermesProviderPresets.ts#L2409-L2435",
            "openclawProviderPresets.ts#L4178-L4210",
            "opencodeProviderPresets.ts#L3389-L3419"
          ]
        },
        {
          "id": "minimax--v9",
          "label": "Anthropic Messages",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.minimaxi.com/anthropic",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "zcodeProviderPresets.ts#L164-L192"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "mistral-ai",
      "name": "Mistral AI",
      "aliases": [
        "chat",
        "codestral",
        "la",
        "le",
        "plateforme",
        "vibe",
        "法国",
        "Mistral",
        "mistral.ai",
        "api.mistral.ai"
      ],
      "tags": [
        "cn_official"
      ],
      "variants": [
        {
          "id": "mistral-ai--v1",
          "label": "OpenAI Chat",
          "protocol": "openai_chat",
          "baseUrl": "https://api.mistral.ai",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "mistral-large-4",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L2352-L2374",
            "claudeProviderPresets.ts#L2710-L2746"
          ]
        },
        {
          "id": "mistral-ai--v2",
          "label": "OpenAI Chat · 完整根",
          "protocol": "openai_chat",
          "baseUrl": "https://api.mistral.ai/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "mistral-large-4",
          "sourceRefs": [
            "codexProviderPresets.ts#L4491-L4535",
            "hermesProviderPresets.ts#L3277-L3313",
            "openclawProviderPresets.ts#L6031-L6088"
          ]
        }
      ],
      "restrictedEntries": [
        {
          "id": "mistral-ai--r1",
          "label": "Mistral AI",
          "category": "adapter_required",
          "endpointTemplate": "https://api.mistral.ai",
          "reason": "缺少端点或无法确定 PCC 线协议，需补证或用户自填。",
          "sourceRefs": [
            "piProviderPresets.ts#L2482-L2515"
          ]
        }
      ]
    },
    {
      "id": "modelflare",
      "name": "Modelflare",
      "aliases": [
        "modelflare.dev"
      ],
      "tags": [
        "aggregator"
      ],
      "variants": [
        {
          "id": "modelflare--v1",
          "label": "Anthropic Messages",
          "protocol": "anthropic_messages",
          "baseUrl": "https://modelflare.dev",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L338-L357"
          ]
        },
        {
          "id": "modelflare--v2",
          "label": "Anthropic Bearer",
          "protocol": "anthropic_messages",
          "baseUrl": "https://modelflare.dev",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "sourceRefs": [
            "claudeProviderPresets.ts#L286-L312"
          ]
        },
        {
          "id": "modelflare--v3",
          "label": "OpenAI Responses · 完整根",
          "protocol": "openai_responses",
          "baseUrl": "https://modelflare.dev/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "gpt-6.1-sol",
          "sourceRefs": [
            "codexProviderPresets.ts#L586-L608",
            "piProviderPresets.ts#L1275-L1294"
          ]
        },
        {
          "id": "modelflare--v4",
          "label": "Gemini",
          "protocol": "gemini",
          "baseUrl": "https://modelflare.dev",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "gemini-3.8-flash",
          "sourceRefs": [
            "geminiProviderPresets.ts#L775-L797"
          ]
        },
        {
          "id": "modelflare--v5",
          "label": "OpenAI Chat · 完整根",
          "protocol": "openai_chat",
          "baseUrl": "https://modelflare.dev/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "gpt-6.1-sol",
          "sourceRefs": [
            "hermesProviderPresets.ts#L1466-L1487",
            "openclawProviderPresets.ts#L2747-L2780",
            "opencodeProviderPresets.ts#L2212-L2240"
          ]
        },
        {
          "id": "modelflare--v6",
          "label": "OpenAI Responses · 完整根 · grok-4.7",
          "protocol": "openai_responses",
          "baseUrl": "https://modelflare.dev/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "grok-4.7",
          "sourceRefs": [
            "grokBuildProviderPresets.ts#L146-L163"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "modelscope",
      "name": "ModelScope",
      "aliases": [
        "魔搭",
        "modelscope.cn",
        "api-inference.modelscope.cn"
      ],
      "tags": [
        "aggregator"
      ],
      "variants": [
        {
          "id": "modelscope--v1",
          "label": "Anthropic Messages",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api-inference.modelscope.cn",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L1747-L1762"
          ]
        },
        {
          "id": "modelscope--v2",
          "label": "Anthropic Bearer",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api-inference.modelscope.cn",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "defaultModel": "ZhipuAI/GLM-5.2",
          "sourceRefs": [
            "claudeProviderPresets.ts#L1891-L1907"
          ]
        },
        {
          "id": "modelscope--v3",
          "label": "OpenAI Chat · 完整根",
          "protocol": "openai_chat",
          "baseUrl": "https://api-inference.modelscope.cn/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "ZhipuAI/GLM-5.2",
          "sourceRefs": [
            "codexProviderPresets.ts#L3024-L3061",
            "piProviderPresets.ts#L1666-L1685",
            "hermesProviderPresets.ts#L2272-L2300",
            "openclawProviderPresets.ts#L4758-L4795",
            "opencodeProviderPresets.ts#L3200-L3232"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "moonshot-kimi",
      "name": "Moonshot Kimi",
      "aliases": [
        "platform.moonshot.cn",
        "api.moonshot.cn"
      ],
      "tags": [
        "cn_official"
      ],
      "variants": [
        {
          "id": "moonshot-kimi--v1",
          "label": "Anthropic Messages",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.moonshot.cn/anthropic",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "zcodeProviderPresets.ts#L105-L134"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "nebius-token-factory",
      "name": "Nebius Token Factory",
      "aliases": [
        "ai",
        "nbis",
        "studio",
        "nebius.com",
        "api.tokenfactory.nebius.com"
      ],
      "tags": [
        "aggregator"
      ],
      "variants": [
        {
          "id": "nebius-token-factory--v1",
          "label": "OpenAI Chat",
          "protocol": "openai_chat",
          "baseUrl": "https://api.tokenfactory.nebius.com",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "zai-org/GLM-5.3",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L2168-L2188",
            "claudeProviderPresets.ts#L2453-L2479"
          ]
        },
        {
          "id": "nebius-token-factory--v2",
          "label": "OpenAI Responses · 完整根",
          "protocol": "openai_responses",
          "baseUrl": "https://api.tokenfactory.nebius.com/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "zai-org/GLM-5.3",
          "sourceRefs": [
            "codexProviderPresets.ts#L4017-L4089"
          ]
        },
        {
          "id": "nebius-token-factory--v3",
          "label": "OpenAI Chat · 完整根",
          "protocol": "openai_chat",
          "baseUrl": "https://api.tokenfactory.nebius.com/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "zai-org/GLM-5.3",
          "sourceRefs": [
            "piProviderPresets.ts#L2386-L2429",
            "hermesProviderPresets.ts#L2961-L3008",
            "openclawProviderPresets.ts#L5447-L5536"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "nekocode",
      "name": "NekoCode",
      "aliases": [
        "nekoapi.ai"
      ],
      "tags": [
        "aggregator"
      ],
      "variants": [
        {
          "id": "nekocode--v1",
          "label": "Anthropic Messages",
          "protocol": "anthropic_messages",
          "baseUrl": "https://nekoapi.ai",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "claude-opus-5-5",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L2630-L2645",
            "hermesProviderPresets.ts#L3589-L3608"
          ]
        },
        {
          "id": "nekocode--v2",
          "label": "Anthropic Bearer",
          "protocol": "anthropic_messages",
          "baseUrl": "https://nekoapi.ai",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "sourceRefs": [
            "claudeProviderPresets.ts#L3236-L3248"
          ]
        },
        {
          "id": "nekocode--v3",
          "label": "OpenAI Responses · 完整根",
          "protocol": "openai_responses",
          "baseUrl": "https://nekoapi.ai/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "gpt-6.1-sol",
          "sourceRefs": [
            "codexProviderPresets.ts#L5069-L5081"
          ]
        }
      ],
      "restrictedEntries": [
        {
          "id": "nekocode--r1",
          "label": "NekoCode (copilot)",
          "category": "adapter_required",
          "endpointTemplate": "https://nekoapi.ai",
          "reason": "依赖自定义请求头(User-Agent)，无法直接按标准静态 API Key 模板映射，请改用同厂标准静态 Key 变体或自定义配置。",
          "sourceRefs": [
            "piProviderPresets.ts#L3272-L3295",
            "openclawProviderPresets.ts#L6626-L6659"
          ]
        },
        {
          "id": "nekocode--r2",
          "label": "NekoCode (opencode)",
          "category": "adapter_required",
          "endpointTemplate": "https://nekoapi.ai/v1",
          "reason": "依赖自定义请求头(User-Agent)，无法直接按标准静态 API Key 模板映射，请改用同厂标准静态 Key 变体或自定义配置。",
          "sourceRefs": [
            "opencodeProviderPresets.ts#L4526-L4571"
          ]
        }
      ]
    },
    {
      "id": "newapi",
      "name": "NewAPI",
      "aliases": [
        "www.newapi.pro"
      ],
      "tags": [],
      "variants": [],
      "restrictedEntries": [
        {
          "id": "newapi--r1",
          "label": "NewAPI",
          "category": "adapter_required",
          "reason": "跨客户端同步模板；实际端点由用户提供，按客户端单独验证协议。",
          "sourceRefs": [
            "universalProviderPresets.ts#L62-L76"
          ]
        }
      ]
    },
    {
      "id": "nous-research",
      "name": "Nous Research",
      "aliases": [
        "nousresearch.com",
        "inference-api.nousresearch.com"
      ],
      "tags": [
        "official"
      ],
      "variants": [
        {
          "id": "nous-research--v1",
          "label": "OpenAI Chat · 完整根",
          "protocol": "openai_chat",
          "baseUrl": "https://inference-api.nousresearch.com/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "Hermes-4-405B",
          "sourceRefs": [
            "hermesProviderPresets.ts#L1788-L1817"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "novita-ai",
      "name": "Novita AI",
      "aliases": [
        "novita.ai",
        "api.novita.ai"
      ],
      "tags": [
        "aggregator"
      ],
      "variants": [
        {
          "id": "novita-ai--v1",
          "label": "Anthropic Messages",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.novita.ai/anthropic",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L1982-L1998"
          ]
        },
        {
          "id": "novita-ai--v2",
          "label": "Anthropic Bearer",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.novita.ai/anthropic",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "defaultModel": "zai-org/glm-5.3",
          "sourceRefs": [
            "claudeProviderPresets.ts#L2184-L2205"
          ]
        },
        {
          "id": "novita-ai--v3",
          "label": "OpenAI Chat · 完整根",
          "protocol": "openai_chat",
          "baseUrl": "https://api.novita.ai/openai/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "zai-org/glm-5.3",
          "sourceRefs": [
            "codexProviderPresets.ts#L3449-L3483"
          ]
        },
        {
          "id": "novita-ai--v4",
          "label": "OpenAI Chat · 完整根",
          "protocol": "openai_chat",
          "baseUrl": "https://api.novita.ai/openai",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "piProviderPresets.ts#L2114-L2141",
            "openclawProviderPresets.ts#L4864-L4946",
            "opencodeProviderPresets.ts#L3827-L3870"
          ]
        },
        {
          "id": "novita-ai--v5",
          "label": "OpenAI Chat · 完整根",
          "protocol": "openai_chat",
          "baseUrl": "https://api.novita.ai/v3/openai",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "zai-org/glm-5.3",
          "sourceRefs": [
            "hermesProviderPresets.ts#L2582-L2631"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "nvidia",
      "name": "Nvidia",
      "aliases": [
        "NVIDIA",
        "英伟达",
        "build.nvidia.com",
        "integrate.api.nvidia.com"
      ],
      "tags": [
        "aggregator"
      ],
      "variants": [
        {
          "id": "nvidia--v1",
          "label": "OpenAI Chat",
          "protocol": "openai_chat",
          "baseUrl": "https://integrate.api.nvidia.com",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "moonshotai/kimi-k2.6",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L2394-L2409",
            "claudeProviderPresets.ts#L2897-L2915",
            "hermesProviderPresets.ts#L2632-L2661"
          ]
        },
        {
          "id": "nvidia--v2",
          "label": "OpenAI Chat · 完整根",
          "protocol": "openai_chat",
          "baseUrl": "https://integrate.api.nvidia.com/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "moonshotai/kimi-k2.6",
          "sourceRefs": [
            "codexProviderPresets.ts#L3570-L3595",
            "piProviderPresets.ts#L2142-L2163",
            "openclawProviderPresets.ts#L4947-L4996",
            "opencodeProviderPresets.ts#L3971-L4014"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "oh-my-opencode",
      "name": "Oh My OpenCode",
      "aliases": [
        "github.com"
      ],
      "tags": [
        "omo"
      ],
      "variants": [],
      "restrictedEntries": [
        {
          "id": "oh-my-opencode--r1",
          "label": "Oh My OpenCode",
          "category": "adapter_required",
          "reason": "缺少端点或无法确定 PCC 线协议，需补证或用户自填。",
          "sourceRefs": [
            "opencodeProviderPresets.ts#L4239-L4251"
          ]
        }
      ]
    },
    {
      "id": "oh-my-opencode-slim",
      "name": "Oh My OpenCode Slim",
      "aliases": [
        "github.com"
      ],
      "tags": [
        "omo-slim"
      ],
      "variants": [],
      "restrictedEntries": [
        {
          "id": "oh-my-opencode-slim--r1",
          "label": "Oh My OpenCode Slim",
          "category": "adapter_required",
          "reason": "缺少端点或无法确定 PCC 线协议，需补证或用户自填。",
          "sourceRefs": [
            "opencodeProviderPresets.ts#L4252-L4264"
          ]
        }
      ]
    },
    {
      "id": "ollama",
      "name": "Ollama",
      "aliases": [
        "本地 Ollama",
        "ollama",
        "ollama.com",
        "localhost"
      ],
      "tags": [
        "local"
      ],
      "variants": [
        {
          "id": "ollama--v1",
          "label": "Anthropic Messages · 本机无凭据",
          "protocol": "anthropic_messages",
          "baseUrl": "http://localhost:11434",
          "pathMode": "legacy",
          "credentialMode": "loopback-none",
          "defaultModel": "qwen3.5",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L2014-L2029",
            "claudeProviderPresets.ts#L2232-L2258"
          ]
        },
        {
          "id": "ollama--v2",
          "label": "OpenAI Responses · 本机无凭据",
          "protocol": "openai_responses",
          "baseUrl": "http://localhost:11434/v1",
          "pathMode": "base-relative",
          "credentialMode": "loopback-none",
          "defaultModel": "gpt-oss:20b",
          "sourceRefs": [
            "codexProviderPresets.ts#L3652-L3710"
          ]
        },
        {
          "id": "ollama--v3",
          "label": "OpenAI Chat · 本机无凭据",
          "protocol": "openai_chat",
          "baseUrl": "http://localhost:11434/v1",
          "pathMode": "base-relative",
          "credentialMode": "loopback-none",
          "defaultModel": "qwen3.5",
          "sourceRefs": [
            "piProviderPresets.ts#L2198-L2219",
            "hermesProviderPresets.ts#L2697-L2722",
            "opencodeProviderPresets.ts#L4120-L4161"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "ollama-cloud",
      "name": "Ollama Cloud",
      "aliases": [
        "ollama.com"
      ],
      "tags": [
        "cloud_provider"
      ],
      "variants": [
        {
          "id": "ollama-cloud--v1",
          "label": "Anthropic Messages",
          "protocol": "anthropic_messages",
          "baseUrl": "https://ollama.com",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L1999-L2013"
          ]
        },
        {
          "id": "ollama-cloud--v2",
          "label": "Anthropic Bearer",
          "protocol": "anthropic_messages",
          "baseUrl": "https://ollama.com",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "defaultModel": "glm-5.3",
          "sourceRefs": [
            "claudeProviderPresets.ts#L2206-L2231"
          ]
        },
        {
          "id": "ollama-cloud--v3",
          "label": "OpenAI Responses · 完整根",
          "protocol": "openai_responses",
          "baseUrl": "https://ollama.com/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "glm-5.3",
          "sourceRefs": [
            "codexProviderPresets.ts#L3596-L3651"
          ]
        },
        {
          "id": "ollama-cloud--v4",
          "label": "OpenAI Chat · 完整根",
          "protocol": "openai_chat",
          "baseUrl": "https://ollama.com/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "glm-5.3",
          "sourceRefs": [
            "piProviderPresets.ts#L2164-L2197",
            "hermesProviderPresets.ts#L2662-L2696",
            "openclawProviderPresets.ts#L4997-L5072"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "openai",
      "name": "OpenAI",
      "aliases": [
        "chatgpt",
        "ChatGPT",
        "Codex",
        "gpt",
        "GPT",
        "openai",
        "OpenAI API",
        "OpenAI Official",
        "platform",
        "openai.com",
        "chatgpt.com",
        "platform.openai.com",
        "api.openai.com"
      ],
      "tags": [
        "cn_official",
        "official",
        "third_party"
      ],
      "variants": [
        {
          "id": "openai--v1",
          "label": "OpenAI Responses",
          "protocol": "openai_responses",
          "baseUrl": "https://api.openai.com",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "gpt-6.1-sol",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L1301-L1314",
            "claudeProviderPresets.ts#L2871-L2896"
          ]
        },
        {
          "id": "openai--v2",
          "label": "OpenAI Responses · 完整根",
          "protocol": "openai_responses",
          "baseUrl": "https://api.openai.com/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "gpt-6.1-sol",
          "sourceRefs": [
            "codexProviderPresets.ts#L1794-L1810",
            "mcodeProviderPresets.ts#L106-L124",
            "openclawProviderPresets.ts#L1583-L1632",
            "opencodeProviderPresets.ts#L2041-L2069"
          ]
        }
      ],
      "restrictedEntries": [
        {
          "id": "openai--r1",
          "label": "Codex",
          "category": "oauth",
          "oauthProvider": "codex",
          "endpointTemplate": "https://chatgpt.com/backend-api/codex",
          "reason": "依赖产品登录或托管 OAuth，请使用内置 codex OAuth 登录入口。",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L1275-L1287",
            "claudeProviderPresets.ts#L2816-L2847"
          ]
        },
        {
          "id": "openai--r2",
          "label": "OpenAI Official",
          "category": "oauth",
          "oauthProvider": "codex",
          "reason": "依赖产品登录或托管 OAuth，请使用内置 codex OAuth 登录入口。",
          "sourceRefs": [
            "codexProviderPresets.ts#L210-L225"
          ]
        }
      ]
    },
    {
      "id": "opencode",
      "name": "OpenCode",
      "aliases": [
        "OpenCode Go",
        "OpenCode Zen",
        "opencode.ai"
      ],
      "tags": [
        "aggregator",
        "third_party"
      ],
      "variants": [
        {
          "id": "opencode--v1",
          "label": "coding · Anthropic Messages",
          "plan": "coding",
          "protocol": "anthropic_messages",
          "baseUrl": "https://opencode.ai/zen/go",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "deepseek-v4.1-flash",
          "sourceRefs": [
            "claudeProviderPresets.ts#L1313-L1339"
          ]
        },
        {
          "id": "opencode--v2",
          "label": "payg · Anthropic Messages",
          "plan": "payg",
          "protocol": "anthropic_messages",
          "baseUrl": "https://opencode.ai/zen",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "claude-sonnet-5-5",
          "sourceRefs": [
            "claudeProviderPresets.ts#L1340-L1364"
          ]
        },
        {
          "id": "opencode--v3",
          "label": "coding · OpenAI Chat · 完整根",
          "plan": "coding",
          "protocol": "openai_chat",
          "baseUrl": "https://opencode.ai/zen/go/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "glm-5.3",
          "sourceRefs": [
            "codexProviderPresets.ts#L4560-L4628"
          ]
        },
        {
          "id": "opencode--v4",
          "label": "payg · OpenAI Responses · 完整根",
          "plan": "payg",
          "protocol": "openai_responses",
          "baseUrl": "https://opencode.ai/zen/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "gpt-6-sol",
          "sourceRefs": [
            "codexProviderPresets.ts#L4629-L4649"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "opencode-go",
      "name": "OpenCode Go",
      "aliases": [
        "opencode.ai"
      ],
      "tags": [
        "third_party"
      ],
      "variants": [
        {
          "id": "opencode-go--v1",
          "label": "Anthropic Messages",
          "protocol": "anthropic_messages",
          "baseUrl": "https://opencode.ai/inference/go/anthropic",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L1334-L1361"
          ]
        },
        {
          "id": "opencode-go--v2",
          "label": "OpenAI Chat · 完整根",
          "protocol": "openai_chat",
          "baseUrl": "https://opencode.ai/zen/go/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "piProviderPresets.ts#L1884-L1941",
            "opencodeProviderPresets.ts#L3533-L3576"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "openmodel",
      "name": "OpenModel",
      "aliases": [
        "www.openmodel.ai",
        "api.openmodel.ai"
      ],
      "tags": [
        "aggregator"
      ],
      "variants": [
        {
          "id": "openmodel--v1",
          "label": "Anthropic Messages",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.openmodel.ai",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "claude-opus-5-5",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L418-L435",
            "piProviderPresets.ts#L561-L577",
            "hermesProviderPresets.ts#L538-L556",
            "openclawProviderPresets.ts#L1058-L1090"
          ]
        },
        {
          "id": "openmodel--v2",
          "label": "Anthropic Bearer",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.openmodel.ai",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "sourceRefs": [
            "claudeProviderPresets.ts#L379-L393"
          ]
        },
        {
          "id": "openmodel--v3",
          "label": "OpenAI Responses · 完整根",
          "protocol": "openai_responses",
          "baseUrl": "https://api.openmodel.ai/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "gpt-6.1-sol",
          "sourceRefs": [
            "codexProviderPresets.ts#L674-L688"
          ]
        },
        {
          "id": "openmodel--v4",
          "label": "Gemini",
          "protocol": "gemini",
          "baseUrl": "https://api.openmodel.ai",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "gemini-4-argon",
          "sourceRefs": [
            "geminiProviderPresets.ts#L225-L242"
          ]
        },
        {
          "id": "openmodel--v5",
          "label": "Anthropic Messages · 完整根",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.openmodel.ai/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "opencodeProviderPresets.ts#L1023-L1048"
          ]
        },
        {
          "id": "openmodel--v6",
          "label": "OpenAI Responses · 完整根 · grok-4.7",
          "protocol": "openai_responses",
          "baseUrl": "https://api.openmodel.ai/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "grok-4.7",
          "sourceRefs": [
            "grokBuildProviderPresets.ts#L205-L215"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "openrouter",
      "name": "OpenRouter",
      "aliases": [
        "openrouter.ai"
      ],
      "tags": [
        "aggregator"
      ],
      "variants": [
        {
          "id": "openrouter--v1",
          "label": "Anthropic Messages",
          "protocol": "anthropic_messages",
          "baseUrl": "https://openrouter.ai/api",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L1927-L1943",
            "piProviderPresets.ts#L2004-L2032"
          ]
        },
        {
          "id": "openrouter--v2",
          "label": "Anthropic Bearer",
          "protocol": "anthropic_messages",
          "baseUrl": "https://openrouter.ai/api",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "defaultModel": "anthropic/claude-sonnet-5.5",
          "sourceRefs": [
            "claudeProviderPresets.ts#L2122-L2139"
          ]
        },
        {
          "id": "openrouter--v3",
          "label": "OpenAI Responses · 完整根",
          "protocol": "openai_responses",
          "baseUrl": "https://openrouter.ai/api/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "openai/gpt-6.1-sol",
          "sourceRefs": [
            "codexProviderPresets.ts#L4755-L4768"
          ]
        },
        {
          "id": "openrouter--v4",
          "label": "Gemini",
          "protocol": "gemini",
          "baseUrl": "https://openrouter.ai/api",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "gemini-3.8-flash",
          "sourceRefs": [
            "geminiProviderPresets.ts#L962-L978"
          ]
        },
        {
          "id": "openrouter--v5",
          "label": "OpenAI Chat · 完整根",
          "protocol": "openai_chat",
          "baseUrl": "https://openrouter.ai/api/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "anthropic/claude-opus-5.5",
          "sourceRefs": [
            "hermesProviderPresets.ts#L1658-L1717",
            "openclawProviderPresets.ts#L4604-L4676"
          ]
        },
        {
          "id": "openrouter--v6",
          "label": "Anthropic Messages · 完整根",
          "protocol": "anthropic_messages",
          "baseUrl": "https://openrouter.ai/api/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "opencodeProviderPresets.ts#L3736-L3785"
          ]
        },
        {
          "id": "openrouter--v7",
          "label": "OpenAI Responses · 完整根 · x-ai/grok-4.7",
          "protocol": "openai_responses",
          "baseUrl": "https://openrouter.ai/api/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "x-ai/grok-4.7",
          "sourceRefs": [
            "grokBuildProviderPresets.ts#L707-L720"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "ospreyai",
      "name": "OspreyAI",
      "aliases": [
        "open.ospreyai.cn"
      ],
      "tags": [
        "aggregator"
      ],
      "variants": [
        {
          "id": "ospreyai--v1",
          "label": "Anthropic Messages",
          "protocol": "anthropic_messages",
          "baseUrl": "https://open.ospreyai.cn",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "claude-opus-5-5",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L620-L639",
            "piProviderPresets.ts#L820-L836",
            "hermesProviderPresets.ts#L800-L818",
            "openclawProviderPresets.ts#L1681-L1712"
          ]
        },
        {
          "id": "ospreyai--v2",
          "label": "Anthropic Bearer",
          "protocol": "anthropic_messages",
          "baseUrl": "https://open.ospreyai.cn",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "sourceRefs": [
            "claudeProviderPresets.ts#L595-L612"
          ]
        },
        {
          "id": "ospreyai--v3",
          "label": "OpenAI Responses · 完整根",
          "protocol": "openai_responses",
          "baseUrl": "https://open.ospreyai.cn/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "gpt-6.1-sol",
          "sourceRefs": [
            "codexProviderPresets.ts#L996-L1012"
          ]
        },
        {
          "id": "ospreyai--v4",
          "label": "Gemini",
          "protocol": "gemini",
          "baseUrl": "https://open.ospreyai.cn",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "gemini-4-argon",
          "sourceRefs": [
            "geminiProviderPresets.ts#L433-L453"
          ]
        },
        {
          "id": "ospreyai--v5",
          "label": "Anthropic Messages · 完整根",
          "protocol": "anthropic_messages",
          "baseUrl": "https://open.ospreyai.cn/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "opencodeProviderPresets.ts#L1432-L1457"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "packycode",
      "name": "PackyCode",
      "aliases": [
        "www.packyapi.ai"
      ],
      "tags": [
        "third_party"
      ],
      "variants": [
        {
          "id": "packycode--v1",
          "label": "Anthropic Messages",
          "protocol": "anthropic_messages",
          "baseUrl": "https://www.packyapi.ai",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "claude-opus-5-5",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L277-L295",
            "piProviderPresets.ts#L433-L449",
            "hermesProviderPresets.ts#L370-L388",
            "openclawProviderPresets.ts#L823-L854"
          ]
        },
        {
          "id": "packycode--v2",
          "label": "Anthropic Bearer",
          "protocol": "anthropic_messages",
          "baseUrl": "https://www.packyapi.ai",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "sourceRefs": [
            "claudeProviderPresets.ts#L215-L236"
          ]
        },
        {
          "id": "packycode--v3",
          "label": "OpenAI Responses · 完整根",
          "protocol": "openai_responses",
          "baseUrl": "https://www.packyapi.ai/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "gpt-6.1-sol",
          "sourceRefs": [
            "codexProviderPresets.ts#L509-L529"
          ]
        },
        {
          "id": "packycode--v4",
          "label": "Gemini",
          "protocol": "gemini",
          "baseUrl": "https://www.packyapi.ai",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "gemini-3.8-flash",
          "sourceRefs": [
            "geminiProviderPresets.ts#L56-L79"
          ]
        },
        {
          "id": "packycode--v5",
          "label": "Anthropic Messages · 完整根",
          "protocol": "anthropic_messages",
          "baseUrl": "https://www.packyapi.ai/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "opencodeProviderPresets.ts#L807-L851"
          ]
        },
        {
          "id": "packycode--v6",
          "label": "OpenAI Responses · 完整根 · grok-4.7",
          "protocol": "openai_responses",
          "baseUrl": "https://www.packyapi.ai/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "grok-4.7",
          "sourceRefs": [
            "grokBuildProviderPresets.ts#L87-L103"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "patewayai",
      "name": "PatewayAI",
      "aliases": [
        "pateway.ai",
        "api.pateway.ai"
      ],
      "tags": [
        "aggregator",
        "third_party"
      ],
      "variants": [
        {
          "id": "patewayai--v1",
          "label": "Anthropic Messages",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.pateway.ai",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L325-L337",
            "claudeProviderPresets.ts#L270-L285"
          ]
        },
        {
          "id": "patewayai--v2",
          "label": "OpenAI Responses · 完整根",
          "protocol": "openai_responses",
          "baseUrl": "https://api.pateway.ai/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "gpt-6.1-sol",
          "sourceRefs": [
            "codexProviderPresets.ts#L570-L585"
          ]
        },
        {
          "id": "patewayai--v3",
          "label": "Gemini",
          "protocol": "gemini",
          "baseUrl": "https://api.pateway.ai",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "gemini-3.8-flash",
          "sourceRefs": [
            "geminiProviderPresets.ts#L120-L139"
          ]
        },
        {
          "id": "patewayai--v4",
          "label": "OpenAI Responses · 完整根 · grok-4.7",
          "protocol": "openai_responses",
          "baseUrl": "https://api.pateway.ai/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "grok-4.7",
          "sourceRefs": [
            "grokBuildProviderPresets.ts#L134-L145"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "pipellm",
      "name": "PIPELLM",
      "aliases": [
        "code.pipellm.ai",
        "cc-api.pipellm.ai"
      ],
      "tags": [
        "aggregator"
      ],
      "variants": [
        {
          "id": "pipellm--v1",
          "label": "Anthropic Messages",
          "protocol": "anthropic_messages",
          "baseUrl": "https://cc-api.pipellm.ai",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "claude-opus-5-5",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L2410-L2420",
            "piProviderPresets.ts#L2672-L2686",
            "hermesProviderPresets.ts#L3353-L3369",
            "openclawProviderPresets.ts#L6156-L6186",
            "opencodeProviderPresets.ts#L4015-L4042"
          ]
        },
        {
          "id": "pipellm--v2",
          "label": "Anthropic Bearer",
          "protocol": "anthropic_messages",
          "baseUrl": "https://cc-api.pipellm.ai",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "defaultModel": "claude-opus-5-5",
          "sourceRefs": [
            "claudeProviderPresets.ts#L2916-L2932"
          ]
        },
        {
          "id": "pipellm--v3",
          "label": "OpenAI Responses · 完整根",
          "protocol": "openai_responses",
          "baseUrl": "https://cc-api.pipellm.ai/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "gpt-6.1-sol",
          "sourceRefs": [
            "codexProviderPresets.ts#L4735-L4754"
          ]
        },
        {
          "id": "pipellm--v4",
          "label": "OpenAI Responses · 完整根 · grok-4.7",
          "protocol": "openai_responses",
          "baseUrl": "https://cc-api.pipellm.ai/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "grok-4.7",
          "sourceRefs": [
            "grokBuildProviderPresets.ts#L697-L706"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "ppio",
      "name": "PPIO",
      "aliases": [
        "ppio.com",
        "api.ppio.com"
      ],
      "tags": [
        "aggregator"
      ],
      "variants": [
        {
          "id": "ppio--v1",
          "label": "Anthropic Messages",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.ppio.com/anthropic",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L751-L770"
          ]
        },
        {
          "id": "ppio--v2",
          "label": "Anthropic Bearer",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.ppio.com/anthropic",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "defaultModel": "deepseek/deepseek-v4.1-flash",
          "sourceRefs": [
            "claudeProviderPresets.ts#L732-L753"
          ]
        },
        {
          "id": "ppio--v3",
          "label": "OpenAI Chat · 完整根",
          "protocol": "openai_chat",
          "baseUrl": "https://api.ppio.com/openai/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "deepseek/deepseek-v4.1-flash",
          "sourceRefs": [
            "codexProviderPresets.ts#L1122-L1154",
            "piProviderPresets.ts#L963-L993",
            "hermesProviderPresets.ts#L965-L999",
            "openclawProviderPresets.ts#L2004-L2087",
            "opencodeProviderPresets.ts#L1688-L1731"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "qiniu",
      "name": "Qiniu",
      "aliases": [
        "s.qiniu.com",
        "api.qnaigc.com"
      ],
      "tags": [
        "aggregator"
      ],
      "variants": [
        {
          "id": "qiniu--v1",
          "label": "Anthropic Messages",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.qnaigc.com",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L577-L591"
          ]
        },
        {
          "id": "qiniu--v2",
          "label": "Anthropic Bearer",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.qnaigc.com",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "sourceRefs": [
            "claudeProviderPresets.ts#L546-L562"
          ]
        },
        {
          "id": "qiniu--v3",
          "label": "OpenAI Responses · 完整根",
          "protocol": "openai_responses",
          "baseUrl": "https://api.qnaigc.com/bypass/openai/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "gpt-6-astra",
          "sourceRefs": [
            "codexProviderPresets.ts#L944-L963"
          ]
        },
        {
          "id": "qiniu--v4",
          "label": "OpenAI Chat · 完整根",
          "protocol": "openai_chat",
          "baseUrl": "https://api.qnaigc.com/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "gpt-6-astra",
          "sourceRefs": [
            "piProviderPresets.ts#L760-L784",
            "hermesProviderPresets.ts#L732-L760",
            "openclawProviderPresets.ts#L1457-L1549",
            "opencodeProviderPresets.ts#L1327-L1378"
          ]
        },
        {
          "id": "qiniu--v5",
          "label": "Gemini",
          "protocol": "gemini",
          "baseUrl": "https://api.qnaigc.com/bypass/vertex",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "gemini-3.8-flash",
          "sourceRefs": [
            "geminiProviderPresets.ts#L371-L393"
          ]
        },
        {
          "id": "qiniu--v6",
          "label": "OpenAI Responses · 完整根 · grok-4.7",
          "protocol": "openai_responses",
          "baseUrl": "https://api.qnaigc.com/bypass/openai/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "grok-4.7",
          "sourceRefs": [
            "grokBuildProviderPresets.ts#L310-L328"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "qwen",
      "name": "Qwen",
      "aliases": [
        "bailian.console.aliyun.com",
        "dashscope.aliyuncs.com"
      ],
      "tags": [
        "cn_official"
      ],
      "variants": [
        {
          "id": "qwen--v1",
          "label": "Anthropic Messages",
          "protocol": "anthropic_messages",
          "baseUrl": "https://dashscope.aliyuncs.com/apps/anthropic",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "zcodeProviderPresets.ts#L193-L222"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "qwencloud",
      "name": "QwenCloud",
      "aliases": [
        "Qwen",
        "qwen",
        "QwenCloud For Coding",
        "QwenCloud Token Plan",
        "通义",
        "阿里",
        "通义千问",
        "千问",
        "home.qwencloud.com",
        "ap-southeast-1.maas.qwencloudapi.com",
        "www.qwencloud.com",
        "coding-intl.dashscope.aliyuncs.com",
        "token-plan.maas.qwencloudapi.com"
      ],
      "tags": [
        "cn_official"
      ],
      "variants": [
        {
          "id": "qwencloud--v1",
          "label": "payg · Anthropic Messages",
          "plan": "payg",
          "protocol": "anthropic_messages",
          "baseUrl": "https://ap-southeast-1.maas.qwencloudapi.com/apps/anthropic",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "qwen3.8-max",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L1638-L1662",
            "hermesProviderPresets.ts#L2162-L2185"
          ]
        },
        {
          "id": "qwencloud--v2",
          "label": "payg · Anthropic Bearer",
          "plan": "payg",
          "protocol": "anthropic_messages",
          "baseUrl": "https://ap-southeast-1.maas.qwencloudapi.com/apps/anthropic",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "defaultModel": "qwen3.8-max",
          "sourceRefs": [
            "claudeProviderPresets.ts#L1774-L1798"
          ]
        },
        {
          "id": "qwencloud--v3",
          "label": "coding · Anthropic Messages",
          "plan": "coding",
          "protocol": "anthropic_messages",
          "baseUrl": "https://coding-intl.dashscope.aliyuncs.com/apps/anthropic",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "qwen3.7-plus",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L1663-L1682",
            "piProviderPresets.ts#L1565-L1588",
            "hermesProviderPresets.ts#L2186-L2213"
          ]
        },
        {
          "id": "qwencloud--v4",
          "label": "coding · Anthropic Bearer",
          "plan": "coding",
          "protocol": "anthropic_messages",
          "baseUrl": "https://coding-intl.dashscope.aliyuncs.com/apps/anthropic",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "defaultModel": "qwen3.7-plus",
          "sourceRefs": [
            "claudeProviderPresets.ts#L1799-L1819"
          ]
        },
        {
          "id": "qwencloud--v5",
          "label": "tokenPlan · Anthropic Messages",
          "plan": "tokenPlan",
          "protocol": "anthropic_messages",
          "baseUrl": "https://token-plan.maas.qwencloudapi.com/apps/anthropic",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "qwen3.8-max",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L1683-L1708",
            "hermesProviderPresets.ts#L2214-L2241"
          ]
        },
        {
          "id": "qwencloud--v6",
          "label": "tokenPlan · Anthropic Bearer",
          "plan": "tokenPlan",
          "protocol": "anthropic_messages",
          "baseUrl": "https://token-plan.maas.qwencloudapi.com/apps/anthropic",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "defaultModel": "qwen3.8-max",
          "sourceRefs": [
            "claudeProviderPresets.ts#L1820-L1848"
          ]
        },
        {
          "id": "qwencloud--v7",
          "label": "payg · OpenAI Responses · 完整根",
          "plan": "payg",
          "protocol": "openai_responses",
          "baseUrl": "https://ap-southeast-1.maas.qwencloudapi.com/compatible-mode/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "qwen3.8-max",
          "sourceRefs": [
            "codexProviderPresets.ts#L2211-L2280"
          ]
        },
        {
          "id": "qwencloud--v8",
          "label": "coding · OpenAI Chat · 完整根",
          "plan": "coding",
          "protocol": "openai_chat",
          "baseUrl": "https://coding-intl.dashscope.aliyuncs.com/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "qwen3.7-plus",
          "sourceRefs": [
            "codexProviderPresets.ts#L2281-L2316"
          ]
        },
        {
          "id": "qwencloud--v9",
          "label": "tokenPlan · OpenAI Responses · 完整根",
          "plan": "tokenPlan",
          "protocol": "openai_responses",
          "baseUrl": "https://token-plan.maas.qwencloudapi.com/compatible-mode/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "qwen3.8-max",
          "sourceRefs": [
            "codexProviderPresets.ts#L2317-L2364"
          ]
        },
        {
          "id": "qwencloud--v10",
          "label": "payg · OpenAI Chat · 完整根",
          "plan": "payg",
          "protocol": "openai_chat",
          "baseUrl": "https://ap-southeast-1.maas.qwencloudapi.com/compatible-mode/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "piProviderPresets.ts#L1546-L1564",
            "opencodeProviderPresets.ts#L2985-L3020"
          ]
        },
        {
          "id": "qwencloud--v11",
          "label": "tokenPlan · OpenAI Chat · 完整根",
          "plan": "tokenPlan",
          "protocol": "openai_chat",
          "baseUrl": "https://token-plan.maas.qwencloudapi.com/compatible-mode/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "piProviderPresets.ts#L1589-L1607"
          ]
        },
        {
          "id": "qwencloud--v12",
          "label": "payg · Anthropic Messages · 完整根",
          "plan": "payg",
          "protocol": "anthropic_messages",
          "baseUrl": "https://ap-southeast-1.maas.qwencloudapi.com/apps/anthropic/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "openclawProviderPresets.ts#L3933-L3971"
          ]
        },
        {
          "id": "qwencloud--v13",
          "label": "coding · Anthropic Messages · 完整根",
          "plan": "coding",
          "protocol": "anthropic_messages",
          "baseUrl": "https://coding-intl.dashscope.aliyuncs.com/apps/anthropic/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "openclawProviderPresets.ts#L3972-L4032",
            "opencodeProviderPresets.ts#L3021-L3059"
          ]
        },
        {
          "id": "qwencloud--v14",
          "label": "tokenPlan · Anthropic Messages · 完整根",
          "plan": "tokenPlan",
          "protocol": "anthropic_messages",
          "baseUrl": "https://token-plan.maas.qwencloudapi.com/apps/anthropic/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "openclawProviderPresets.ts#L4033-L4072",
            "opencodeProviderPresets.ts#L3060-L3095"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "relaxycode",
      "name": "RelaxyCode",
      "aliases": [
        "www.relaxycode.com"
      ],
      "tags": [
        "third_party"
      ],
      "variants": [
        {
          "id": "relaxycode--v1",
          "label": "Anthropic Messages",
          "protocol": "anthropic_messages",
          "baseUrl": "https://www.relaxycode.com",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L1903-L1913"
          ]
        },
        {
          "id": "relaxycode--v2",
          "label": "Anthropic Bearer",
          "protocol": "anthropic_messages",
          "baseUrl": "https://www.relaxycode.com",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "sourceRefs": [
            "claudeProviderPresets.ts#L2093-L2105"
          ]
        },
        {
          "id": "relaxycode--v3",
          "label": "OpenAI Responses · 完整根",
          "protocol": "openai_responses",
          "baseUrl": "https://www.relaxycode.com/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "gpt-6-astra",
          "sourceRefs": [
            "codexProviderPresets.ts#L4699-L4711"
          ]
        },
        {
          "id": "relaxycode--v4",
          "label": "OpenAI Responses · 完整根 · grok-4.7",
          "protocol": "openai_responses",
          "baseUrl": "https://www.relaxycode.com/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "grok-4.7",
          "sourceRefs": [
            "grokBuildProviderPresets.ts#L677-L685"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "rightcode",
      "name": "RightCode",
      "aliases": [
        "www.rightapi.ai"
      ],
      "tags": [
        "third_party"
      ],
      "variants": [
        {
          "id": "rightcode--v1",
          "label": "Anthropic Messages",
          "protocol": "anthropic_messages",
          "baseUrl": "https://www.rightapi.ai/claude",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "claude-opus-5-5",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L1032-L1045",
            "hermesProviderPresets.ts#L1368-L1387",
            "openclawProviderPresets.ts#L2586-L2618"
          ]
        },
        {
          "id": "rightcode--v2",
          "label": "Anthropic Bearer",
          "protocol": "anthropic_messages",
          "baseUrl": "https://www.rightapi.ai/claude",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "sourceRefs": [
            "claudeProviderPresets.ts#L1035-L1050"
          ]
        },
        {
          "id": "rightcode--v3",
          "label": "OpenAI Responses · 完整根",
          "protocol": "openai_responses",
          "baseUrl": "https://www.rightapi.ai/codex/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "gpt-6.1-sol",
          "sourceRefs": [
            "codexProviderPresets.ts#L1520-L1535",
            "piProviderPresets.ts#L1204-L1221",
            "opencodeProviderPresets.ts#L2070-L2096"
          ]
        },
        {
          "id": "rightcode--v4",
          "label": "OpenAI Responses · 完整根 · grok-4.7",
          "protocol": "openai_responses",
          "baseUrl": "https://www.rightapi.ai/codex/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "grok-4.7",
          "sourceRefs": [
            "grokBuildProviderPresets.ts#L526-L537"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "runapi",
      "name": "RunAPI",
      "aliases": [
        "runapi.host",
        "runapi.co"
      ],
      "tags": [
        "aggregator"
      ],
      "variants": [
        {
          "id": "runapi--v1",
          "label": "Anthropic Messages",
          "protocol": "anthropic_messages",
          "baseUrl": "https://runapi.host",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "claude-sonnet-5-5",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L404-L417",
            "hermesProviderPresets.ts#L512-L537",
            "openclawProviderPresets.ts#L1026-L1057",
            "opencodeProviderPresets.ts#L997-L1022"
          ]
        },
        {
          "id": "runapi--v2",
          "label": "Anthropic Bearer",
          "protocol": "anthropic_messages",
          "baseUrl": "https://runapi.host",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "sourceRefs": [
            "claudeProviderPresets.ts#L363-L378"
          ]
        },
        {
          "id": "runapi--v3",
          "label": "OpenAI Responses · 完整根",
          "protocol": "openai_responses",
          "baseUrl": "https://runapi.host/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "gpt-6.1-sol",
          "sourceRefs": [
            "codexProviderPresets.ts#L658-L673"
          ]
        },
        {
          "id": "runapi--v4",
          "label": "Anthropic Messages",
          "protocol": "anthropic_messages",
          "baseUrl": "https://runapi.co",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "piProviderPresets.ts#L544-L560"
          ]
        },
        {
          "id": "runapi--v5",
          "label": "Gemini",
          "protocol": "gemini",
          "baseUrl": "https://runapi.host",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "gemini-3.8-flash",
          "sourceRefs": [
            "geminiProviderPresets.ts#L204-L224"
          ]
        },
        {
          "id": "runapi--v6",
          "label": "OpenAI Responses · 完整根 · grok-4.7",
          "protocol": "openai_responses",
          "baseUrl": "https://runapi.host/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "grok-4.7",
          "sourceRefs": [
            "grokBuildProviderPresets.ts#L193-L204"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "runtoken",
      "name": "RunToken",
      "aliases": [
        "www.runtoken.ai"
      ],
      "tags": [
        "aggregator"
      ],
      "variants": [
        {
          "id": "runtoken--v1",
          "label": "Anthropic Messages",
          "protocol": "anthropic_messages",
          "baseUrl": "https://www.runtoken.ai",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "claude-opus-5-5",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L2558-L2574",
            "piProviderPresets.ts#L3211-L3225",
            "hermesProviderPresets.ts#L3520-L3536",
            "openclawProviderPresets.ts#L6501-L6531"
          ]
        },
        {
          "id": "runtoken--v2",
          "label": "Anthropic Bearer",
          "protocol": "anthropic_messages",
          "baseUrl": "https://www.runtoken.ai",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "sourceRefs": [
            "claudeProviderPresets.ts#L3176-L3189"
          ]
        },
        {
          "id": "runtoken--v3",
          "label": "OpenAI Responses · 完整根",
          "protocol": "openai_responses",
          "baseUrl": "https://www.runtoken.ai/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "gpt-6.1-sol",
          "sourceRefs": [
            "codexProviderPresets.ts#L5003-L5019"
          ]
        },
        {
          "id": "runtoken--v4",
          "label": "Gemini",
          "protocol": "gemini",
          "baseUrl": "https://www.runtoken.ai",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "gemini-4-argon",
          "sourceRefs": [
            "geminiProviderPresets.ts#L1054-L1070"
          ]
        },
        {
          "id": "runtoken--v5",
          "label": "Anthropic Messages · 完整根",
          "protocol": "anthropic_messages",
          "baseUrl": "https://www.runtoken.ai/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "opencodeProviderPresets.ts#L4429-L4452"
          ]
        },
        {
          "id": "runtoken--v6",
          "label": "OpenAI Responses · 完整根 · grok-4.7",
          "protocol": "openai_responses",
          "baseUrl": "https://www.runtoken.ai/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "grok-4.7",
          "sourceRefs": [
            "grokBuildProviderPresets.ts#L765-L777"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "sambanova",
      "name": "SambaNova",
      "aliases": [
        "sambacloud",
        "sambanova.ai",
        "api.sambanova.ai"
      ],
      "tags": [
        "cloud_provider"
      ],
      "variants": [
        {
          "id": "sambanova--v1",
          "label": "Anthropic Messages",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.sambanova.ai",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L2227-L2243"
          ]
        },
        {
          "id": "sambanova--v2",
          "label": "Anthropic Bearer",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.sambanova.ai",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "defaultModel": "MiniMax-M3",
          "sourceRefs": [
            "claudeProviderPresets.ts#L2539-L2569"
          ]
        },
        {
          "id": "sambanova--v3",
          "label": "OpenAI Responses · 完整根",
          "protocol": "openai_responses",
          "baseUrl": "https://api.sambanova.ai/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "MiniMax-M3",
          "sourceRefs": [
            "codexProviderPresets.ts#L4259-L4304"
          ]
        },
        {
          "id": "sambanova--v4",
          "label": "OpenAI Chat · 完整根",
          "protocol": "openai_chat",
          "baseUrl": "https://api.sambanova.ai/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "MiniMax-M3",
          "sourceRefs": [
            "piProviderPresets.ts#L2545-L2582",
            "hermesProviderPresets.ts#L3113-L3136",
            "openclawProviderPresets.ts#L5714-L5764"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "shengsuanyun",
      "name": "Shengsuanyun",
      "aliases": [
        "www.shengsuanyun.com",
        "router.shengsuanyun.com"
      ],
      "tags": [
        "aggregator"
      ],
      "variants": [
        {
          "id": "shengsuanyun--v1",
          "label": "Anthropic Messages",
          "protocol": "anthropic_messages",
          "baseUrl": "https://router.shengsuanyun.com/api",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L640-L658",
            "piProviderPresets.ts#L837-L854",
            "openclawProviderPresets.ts#L1713-L1773"
          ]
        },
        {
          "id": "shengsuanyun--v2",
          "label": "Anthropic Bearer",
          "protocol": "anthropic_messages",
          "baseUrl": "https://router.shengsuanyun.com/api",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "defaultModel": "anthropic/claude-sonnet-5.5",
          "sourceRefs": [
            "claudeProviderPresets.ts#L613-L632"
          ]
        },
        {
          "id": "shengsuanyun--v3",
          "label": "OpenAI Responses · 完整根",
          "protocol": "openai_responses",
          "baseUrl": "https://router.shengsuanyun.com/api/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "openai/gpt-6.1-sol",
          "sourceRefs": [
            "codexProviderPresets.ts#L1013-L1028"
          ]
        },
        {
          "id": "shengsuanyun--v4",
          "label": "Gemini",
          "protocol": "gemini",
          "baseUrl": "https://router.shengsuanyun.com/api",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "google/gemini-3.8-flash",
          "sourceRefs": [
            "geminiProviderPresets.ts#L285-L303"
          ]
        },
        {
          "id": "shengsuanyun--v5",
          "label": "OpenAI Chat · 完整根",
          "protocol": "openai_chat",
          "baseUrl": "https://router.shengsuanyun.com/api/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "openai/gpt-6.1-sol",
          "sourceRefs": [
            "hermesProviderPresets.ts#L819-L846"
          ]
        },
        {
          "id": "shengsuanyun--v6",
          "label": "Anthropic Messages · 完整根",
          "protocol": "anthropic_messages",
          "baseUrl": "https://router.shengsuanyun.com/api/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "opencodeProviderPresets.ts#L1458-L1503"
          ]
        },
        {
          "id": "shengsuanyun--v7",
          "label": "OpenAI Responses · 完整根 · x-ai/grok-4.7",
          "protocol": "openai_responses",
          "baseUrl": "https://router.shengsuanyun.com/api/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "x-ai/grok-4.7",
          "sourceRefs": [
            "grokBuildProviderPresets.ts#L247-L262"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "siliconflow",
      "name": "SiliconFlow",
      "aliases": [
        "SiliconFlow en",
        "硅基流动",
        "硅基",
        "siliconflow.cn",
        "api.siliconflow.cn",
        "siliconflow.com",
        "api.siliconflow.com"
      ],
      "tags": [
        "aggregator"
      ],
      "variants": [
        {
          "id": "siliconflow--v1",
          "label": "国内 · Anthropic Messages",
          "region": "cn",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.siliconflow.cn",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L871-L892"
          ]
        },
        {
          "id": "siliconflow--v2",
          "label": "国内 · Anthropic Bearer",
          "region": "cn",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.siliconflow.cn",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "defaultModel": "deepseek-ai/DeepSeek-V4-Flash",
          "sourceRefs": [
            "claudeProviderPresets.ts#L865-L887"
          ]
        },
        {
          "id": "siliconflow--v3",
          "label": "国际 · Anthropic Messages",
          "region": "intl",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.siliconflow.com",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L893-L913"
          ]
        },
        {
          "id": "siliconflow--v4",
          "label": "国际 · Anthropic Bearer",
          "region": "intl",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.siliconflow.com",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "defaultModel": "MiniMaxAI/MiniMax-M3",
          "sourceRefs": [
            "claudeProviderPresets.ts#L888-L909"
          ]
        },
        {
          "id": "siliconflow--v5",
          "label": "国内 · OpenAI Chat · 完整根",
          "region": "cn",
          "protocol": "openai_chat",
          "baseUrl": "https://api.siliconflow.cn/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "deepseek-ai/DeepSeek-V4-Flash",
          "sourceRefs": [
            "codexProviderPresets.ts#L1320-L1361",
            "hermesProviderPresets.ts#L1138-L1169",
            "openclawProviderPresets.ts#L2258-L2298",
            "opencodeProviderPresets.ts#L3577-L3611"
          ]
        },
        {
          "id": "siliconflow--v6",
          "label": "国际 · OpenAI Chat · 完整根",
          "region": "intl",
          "protocol": "openai_chat",
          "baseUrl": "https://api.siliconflow.com/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "MiniMaxAI/MiniMax-M3",
          "sourceRefs": [
            "codexProviderPresets.ts#L1362-L1392",
            "hermesProviderPresets.ts#L1170-L1210",
            "openclawProviderPresets.ts#L2299-L2336",
            "opencodeProviderPresets.ts#L3612-L3671"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "soleapi",
      "name": "SoleAPI",
      "aliases": [
        "soleapi.com"
      ],
      "tags": [
        "aggregator"
      ],
      "variants": [
        {
          "id": "soleapi--v1",
          "label": "Anthropic Messages",
          "protocol": "anthropic_messages",
          "baseUrl": "https://soleapi.com",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "claude-opus-5-5",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L996-L1016",
            "piProviderPresets.ts#L1159-L1185",
            "hermesProviderPresets.ts#L1329-L1347",
            "openclawProviderPresets.ts#L2522-L2554"
          ]
        },
        {
          "id": "soleapi--v2",
          "label": "Anthropic Bearer",
          "protocol": "anthropic_messages",
          "baseUrl": "https://soleapi.com",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "sourceRefs": [
            "claudeProviderPresets.ts#L1002-L1017"
          ]
        },
        {
          "id": "soleapi--v3",
          "label": "OpenAI Responses · 完整根",
          "protocol": "openai_responses",
          "baseUrl": "https://soleapi.com/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "gpt-6.1-sol",
          "sourceRefs": [
            "codexProviderPresets.ts#L1487-L1502"
          ]
        },
        {
          "id": "soleapi--v4",
          "label": "Gemini",
          "protocol": "gemini",
          "baseUrl": "https://soleapi.com",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "gemini-3.8-flash",
          "sourceRefs": [
            "geminiProviderPresets.ts#L647-L666"
          ]
        },
        {
          "id": "soleapi--v5",
          "label": "Anthropic Messages · 完整根",
          "protocol": "anthropic_messages",
          "baseUrl": "https://soleapi.com/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "opencodeProviderPresets.ts#L1975-L2004"
          ]
        },
        {
          "id": "soleapi--v6",
          "label": "OpenAI Responses · 完整根 · grok-4.7",
          "protocol": "openai_responses",
          "baseUrl": "https://soleapi.com/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "grok-4.7",
          "sourceRefs": [
            "grokBuildProviderPresets.ts#L501-L512"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "soruxgpt",
      "name": "SoruxGPT",
      "aliases": [
        "SoruxGPT Coding Plan",
        "ai.soruxgpt.com",
        "app.soruxgpt.com"
      ],
      "tags": [
        "aggregator"
      ],
      "variants": [
        {
          "id": "soruxgpt--v1",
          "label": "Anthropic Messages",
          "protocol": "anthropic_messages",
          "baseUrl": "https://ai.soruxgpt.com",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "claude-opus-5-5",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L2518-L2540",
            "piProviderPresets.ts#L3181-L3195",
            "hermesProviderPresets.ts#L3486-L3502",
            "openclawProviderPresets.ts#L6439-L6469"
          ]
        },
        {
          "id": "soruxgpt--v2",
          "label": "payg · Anthropic Bearer",
          "plan": "payg",
          "protocol": "anthropic_messages",
          "baseUrl": "https://ai.soruxgpt.com",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "sourceRefs": [
            "claudeProviderPresets.ts#L3121-L3142"
          ]
        },
        {
          "id": "soruxgpt--v3",
          "label": "codingPlan · Anthropic Bearer",
          "plan": "codingPlan",
          "protocol": "anthropic_messages",
          "baseUrl": "https://app.soruxgpt.com/api/cc",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "sourceRefs": [
            "claudeProviderPresets.ts#L3143-L3161"
          ]
        },
        {
          "id": "soruxgpt--v4",
          "label": "payg · OpenAI Responses · 完整根",
          "plan": "payg",
          "protocol": "openai_responses",
          "baseUrl": "https://ai.soruxgpt.com/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "gpt-6.1-sol",
          "sourceRefs": [
            "codexProviderPresets.ts#L4945-L4966"
          ]
        },
        {
          "id": "soruxgpt--v5",
          "label": "codingPlan · OpenAI Responses · 完整根",
          "plan": "codingPlan",
          "protocol": "openai_responses",
          "baseUrl": "https://app.soruxgpt.com/api/codex",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "gpt-6.1-sol",
          "sourceRefs": [
            "codexProviderPresets.ts#L4967-L4985"
          ]
        },
        {
          "id": "soruxgpt--v6",
          "label": "Gemini",
          "protocol": "gemini",
          "baseUrl": "https://ai.soruxgpt.com",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "gemini-4-argon",
          "sourceRefs": [
            "geminiProviderPresets.ts#L1014-L1036"
          ]
        },
        {
          "id": "soruxgpt--v7",
          "label": "OpenAI Responses · 完整根",
          "protocol": "openai_responses",
          "baseUrl": "https://ai.soruxgpt.com/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "grok-4.7",
          "sourceRefs": [
            "grokBuildProviderPresets.ts#L736-L751"
          ]
        },
        {
          "id": "soruxgpt--v8",
          "label": "Anthropic Messages · 完整根",
          "protocol": "anthropic_messages",
          "baseUrl": "https://ai.soruxgpt.com/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "opencodeProviderPresets.ts#L4381-L4404"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "soshow",
      "name": "Soshow",
      "aliases": [
        "aimarket.so-show.com",
        "maas.so-show.com"
      ],
      "tags": [
        "aggregator"
      ],
      "variants": [
        {
          "id": "soshow--v1",
          "label": "Anthropic Messages",
          "protocol": "anthropic_messages",
          "baseUrl": "https://maas.so-show.com",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "claude-opus-5",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L1216-L1239",
            "piProviderPresets.ts#L1409-L1430",
            "hermesProviderPresets.ts#L1638-L1657",
            "openclawProviderPresets.ts#L3053-L3097"
          ]
        },
        {
          "id": "soshow--v2",
          "label": "Anthropic Bearer",
          "protocol": "anthropic_messages",
          "baseUrl": "https://maas.so-show.com",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "sourceRefs": [
            "claudeProviderPresets.ts#L1254-L1272"
          ]
        },
        {
          "id": "soshow--v3",
          "label": "OpenAI Responses · 完整根",
          "protocol": "openai_responses",
          "baseUrl": "https://maas.so-show.com/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "gpt-6.1-sol",
          "sourceRefs": [
            "codexProviderPresets.ts#L1752-L1766"
          ]
        },
        {
          "id": "soshow--v4",
          "label": "Anthropic Messages · 完整根",
          "protocol": "anthropic_messages",
          "baseUrl": "https://maas.so-show.com/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "opencodeProviderPresets.ts#L2465-L2491"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "sssaicode",
      "name": "SSSAiCode",
      "aliases": [
        "sssaicodeapi.com",
        "node-hk.sssaicodeapi.com"
      ],
      "tags": [
        "third_party"
      ],
      "variants": [
        {
          "id": "sssaicode--v1",
          "label": "Anthropic Messages",
          "protocol": "anthropic_messages",
          "baseUrl": "https://node-hk.sssaicodeapi.com/api",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "claude-opus-5-5",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L977-L995",
            "piProviderPresets.ts#L1141-L1158",
            "hermesProviderPresets.ts#L1309-L1328",
            "openclawProviderPresets.ts#L2489-L2521"
          ]
        },
        {
          "id": "sssaicode--v2",
          "label": "Anthropic Bearer",
          "protocol": "anthropic_messages",
          "baseUrl": "https://node-hk.sssaicodeapi.com/api",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "sourceRefs": [
            "claudeProviderPresets.ts#L981-L1001"
          ]
        },
        {
          "id": "sssaicode--v3",
          "label": "OpenAI Responses · 完整根",
          "protocol": "openai_responses",
          "baseUrl": "https://node-hk.sssaicodeapi.com/api/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "gpt-6.1-sol",
          "sourceRefs": [
            "codexProviderPresets.ts#L1466-L1486"
          ]
        },
        {
          "id": "sssaicode--v4",
          "label": "Gemini",
          "protocol": "gemini",
          "baseUrl": "https://node-hk.sssaicodeapi.com/api",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "gemini-3.8-flash",
          "sourceRefs": [
            "geminiProviderPresets.ts#L623-L646"
          ]
        },
        {
          "id": "sssaicode--v5",
          "label": "Anthropic Messages · 完整根",
          "protocol": "anthropic_messages",
          "baseUrl": "https://node-hk.sssaicodeapi.com/api/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "opencodeProviderPresets.ts#L1948-L1974"
          ]
        },
        {
          "id": "sssaicode--v6",
          "label": "OpenAI Responses · 完整根 · grok-4.7",
          "protocol": "openai_responses",
          "baseUrl": "https://node-hk.sssaicodeapi.com/api/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "grok-4.7",
          "sourceRefs": [
            "grokBuildProviderPresets.ts#L481-L500"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "stepfun",
      "name": "StepFun",
      "aliases": [
        "StepFun API",
        "StepFun API en",
        "StepFun en",
        "StepFun Step Plan",
        "阶跃星辰",
        "platform.stepfun.com",
        "api.stepfun.com",
        "platform.stepfun.ai",
        "api.stepfun.ai"
      ],
      "tags": [
        "cn_official"
      ],
      "variants": [
        {
          "id": "stepfun--v1",
          "label": "国内 · Anthropic Messages",
          "region": "cn",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.stepfun.com/step_plan",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L1709-L1727"
          ]
        },
        {
          "id": "stepfun--v2",
          "label": "国内 · Anthropic Bearer",
          "region": "cn",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.stepfun.com/step_plan",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "defaultModel": "step-5-preview",
          "sourceRefs": [
            "claudeProviderPresets.ts#L1849-L1869"
          ]
        },
        {
          "id": "stepfun--v3",
          "label": "国际 · Anthropic Messages",
          "region": "intl",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.stepfun.ai/step_plan",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L1728-L1746"
          ]
        },
        {
          "id": "stepfun--v4",
          "label": "国际 · Anthropic Bearer",
          "region": "intl",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.stepfun.ai/step_plan",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "defaultModel": "step-3.5-flash-2603",
          "sourceRefs": [
            "claudeProviderPresets.ts#L1870-L1890"
          ]
        },
        {
          "id": "stepfun--v5",
          "label": "国内 · payg · OpenAI Responses · 完整根",
          "region": "cn",
          "plan": "payg",
          "protocol": "openai_responses",
          "baseUrl": "https://api.stepfun.com/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "step-3.7-flash",
          "sourceRefs": [
            "codexProviderPresets.ts#L2940-L2962"
          ]
        },
        {
          "id": "stepfun--v6",
          "label": "国际 · payg · OpenAI Responses · 完整根",
          "region": "intl",
          "plan": "payg",
          "protocol": "openai_responses",
          "baseUrl": "https://api.stepfun.ai/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "step-3.7-flash",
          "sourceRefs": [
            "codexProviderPresets.ts#L2963-L2983"
          ]
        },
        {
          "id": "stepfun--v7",
          "label": "国内 · stepPlan · OpenAI Chat · 完整根",
          "region": "cn",
          "plan": "stepPlan",
          "protocol": "openai_chat",
          "baseUrl": "https://api.stepfun.com/step_plan/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "step-3.7-flash",
          "sourceRefs": [
            "codexProviderPresets.ts#L2984-L3003"
          ]
        },
        {
          "id": "stepfun--v8",
          "label": "国际 · stepPlan · OpenAI Chat · 完整根",
          "region": "intl",
          "plan": "stepPlan",
          "protocol": "openai_chat",
          "baseUrl": "https://api.stepfun.ai/step_plan/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "step-3.7-flash",
          "sourceRefs": [
            "codexProviderPresets.ts#L3004-L3023"
          ]
        },
        {
          "id": "stepfun--v9",
          "label": "国内 · OpenAI Chat · 完整根",
          "region": "cn",
          "protocol": "openai_chat",
          "baseUrl": "https://api.stepfun.com/step_plan/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "piProviderPresets.ts#L1608-L1625",
            "openclawProviderPresets.ts#L4073-L4108",
            "opencodeProviderPresets.ts#L3096-L3128"
          ]
        },
        {
          "id": "stepfun--v10",
          "label": "国际 · OpenAI Chat · 完整根",
          "region": "intl",
          "protocol": "openai_chat",
          "baseUrl": "https://api.stepfun.ai/step_plan/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "piProviderPresets.ts#L1626-L1643",
            "openclawProviderPresets.ts#L4109-L4144",
            "opencodeProviderPresets.ts#L3129-L3160"
          ]
        },
        {
          "id": "stepfun--v11",
          "label": "OpenAI Chat · 完整根",
          "protocol": "openai_chat",
          "baseUrl": "https://api.stepfun.com/step_plan/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "piProviderPresets.ts#L1644-L1665",
            "opencodeProviderPresets.ts#L3161-L3199"
          ]
        },
        {
          "id": "stepfun--v12",
          "label": "OpenAI Chat · 完整根",
          "protocol": "openai_chat",
          "baseUrl": "https://api.stepfun.ai/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "step-3.5-flash",
          "sourceRefs": [
            "hermesProviderPresets.ts#L2242-L2271"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "streamlake",
      "name": "StreamLake",
      "aliases": [
        "kat-coder",
        "kwaikat",
        "StreamLake en",
        "vanchin",
        "万擎",
        "可灵",
        "快手",
        "www.streamlake.com",
        "wanqing.streamlakeapi.com",
        "console.streamlake.ai",
        "vanchin.streamlake.ai"
      ],
      "tags": [
        "cn_official"
      ],
      "variants": [
        {
          "id": "streamlake--v1",
          "label": "国内 · Anthropic Bearer",
          "region": "cn",
          "protocol": "anthropic_messages",
          "baseUrl": "https://wanqing.streamlakeapi.com/api/gateway/v1/endpoints/kat-coder-pro-v2.5/claude-code-proxy",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "defaultModel": "kat-coder-pro-v2.5",
          "sourceRefs": [
            "claudeProviderPresets.ts#L1908-L1928"
          ]
        },
        {
          "id": "streamlake--v2",
          "label": "国内 · Anthropic Messages",
          "region": "cn",
          "protocol": "anthropic_messages",
          "baseUrl": "https://wanqing.streamlakeapi.com/api/gateway/v1/endpoints/kat-coder-pro-v2.5/claude-code-proxy",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "kat-coder-pro-v2.5",
          "sourceRefs": [
            "hermesProviderPresets.ts#L2301-L2321"
          ]
        },
        {
          "id": "streamlake--v3",
          "label": "国际 · Anthropic Bearer",
          "region": "intl",
          "protocol": "anthropic_messages",
          "baseUrl": "https://vanchin.streamlake.ai/api/gateway/v1/endpoints/kat-coder-pro-v2.5/claude-code-proxy",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "defaultModel": "kat-coder-pro-v2.5",
          "sourceRefs": [
            "claudeProviderPresets.ts#L1929-L1948"
          ]
        },
        {
          "id": "streamlake--v4",
          "label": "国际 · Anthropic Messages",
          "region": "intl",
          "protocol": "anthropic_messages",
          "baseUrl": "https://vanchin.streamlake.ai/api/gateway/v1/endpoints/kat-coder-pro-v2.5/claude-code-proxy",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "kat-coder-pro-v2.5",
          "sourceRefs": [
            "hermesProviderPresets.ts#L2322-L2341"
          ]
        },
        {
          "id": "streamlake--v5",
          "label": "国内 · OpenAI Responses · 完整根",
          "region": "cn",
          "protocol": "openai_responses",
          "baseUrl": "https://wanqing.streamlakeapi.com/api/gateway/v1/endpoints",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "kat-coder-pro-v2.5",
          "sourceRefs": [
            "codexProviderPresets.ts#L3062-L3086"
          ]
        },
        {
          "id": "streamlake--v6",
          "label": "国际 · OpenAI Responses · 完整根",
          "region": "intl",
          "protocol": "openai_responses",
          "baseUrl": "https://vanchin.streamlake.ai/api/gateway/v1/endpoints",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "kat-coder-pro-v2.5",
          "sourceRefs": [
            "codexProviderPresets.ts#L3087-L3107"
          ]
        },
        {
          "id": "streamlake--v7",
          "label": "国内 · OpenAI Chat · 完整根",
          "region": "cn",
          "protocol": "openai_chat",
          "baseUrl": "https://wanqing.streamlakeapi.com/api/gateway/v1/endpoints",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "piProviderPresets.ts#L1686-L1703",
            "openclawProviderPresets.ts#L4211-L4233",
            "opencodeProviderPresets.ts#L3233-L3259"
          ]
        },
        {
          "id": "streamlake--v8",
          "label": "国际 · OpenAI Chat · 完整根",
          "region": "intl",
          "protocol": "openai_chat",
          "baseUrl": "https://vanchin.streamlake.ai/api/gateway/v1/endpoints",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "piProviderPresets.ts#L1704-L1720",
            "openclawProviderPresets.ts#L4234-L4255",
            "opencodeProviderPresets.ts#L3260-L3285"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "stringai",
      "name": "StringAI",
      "aliases": [
        "www.string.ink"
      ],
      "tags": [
        "aggregator"
      ],
      "variants": [
        {
          "id": "stringai--v1",
          "label": "Anthropic Messages",
          "protocol": "anthropic_messages",
          "baseUrl": "https://www.string.ink",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L377-L389"
          ]
        },
        {
          "id": "stringai--v2",
          "label": "Anthropic Bearer",
          "protocol": "anthropic_messages",
          "baseUrl": "https://www.string.ink",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "sourceRefs": [
            "claudeProviderPresets.ts#L332-L346"
          ]
        },
        {
          "id": "stringai--v3",
          "label": "OpenAI Responses · 完整根",
          "protocol": "openai_responses",
          "baseUrl": "https://www.string.ink/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "gpt-6-astra",
          "sourceRefs": [
            "codexProviderPresets.ts#L626-L640"
          ]
        },
        {
          "id": "stringai--v4",
          "label": "OpenAI Chat · 完整根",
          "protocol": "openai_chat",
          "baseUrl": "https://www.string.ink/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "gpt-6-astra",
          "sourceRefs": [
            "piProviderPresets.ts#L509-L525",
            "hermesProviderPresets.ts#L470-L491",
            "openclawProviderPresets.ts#L964-L994",
            "opencodeProviderPresets.ts#L944-L969"
          ]
        },
        {
          "id": "stringai--v5",
          "label": "Gemini",
          "protocol": "gemini",
          "baseUrl": "https://www.string.ink",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "gemini-3.8-flash",
          "sourceRefs": [
            "geminiProviderPresets.ts#L161-L181"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "subrouter",
      "name": "SubRouter",
      "aliases": [
        "subrouter.ai"
      ],
      "tags": [
        "aggregator"
      ],
      "variants": [
        {
          "id": "subrouter--v1",
          "label": "Anthropic Messages",
          "protocol": "anthropic_messages",
          "baseUrl": "https://subrouter.ai",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L607-L619"
          ]
        },
        {
          "id": "subrouter--v2",
          "label": "Anthropic Bearer",
          "protocol": "anthropic_messages",
          "baseUrl": "https://subrouter.ai",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "sourceRefs": [
            "claudeProviderPresets.ts#L580-L594"
          ]
        },
        {
          "id": "subrouter--v3",
          "label": "OpenAI Responses · 完整根",
          "protocol": "openai_responses",
          "baseUrl": "https://subrouter.ai/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "gpt-6.1-sol",
          "sourceRefs": [
            "codexProviderPresets.ts#L980-L995"
          ]
        },
        {
          "id": "subrouter--v4",
          "label": "OpenAI Chat · 完整根",
          "protocol": "openai_chat",
          "baseUrl": "https://subrouter.ai/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "gpt-6.1-sol",
          "sourceRefs": [
            "piProviderPresets.ts#L803-L819",
            "hermesProviderPresets.ts#L781-L799",
            "openclawProviderPresets.ts#L1633-L1680",
            "opencodeProviderPresets.ts#L1406-L1431"
          ]
        },
        {
          "id": "subrouter--v5",
          "label": "Gemini · 完整根",
          "protocol": "gemini",
          "baseUrl": "https://subrouter.ai/v1beta",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "gemini-3.8-flash",
          "sourceRefs": [
            "geminiProviderPresets.ts#L414-L432"
          ]
        },
        {
          "id": "subrouter--v6",
          "label": "OpenAI Responses · 完整根 · grok-4.7",
          "protocol": "openai_responses",
          "baseUrl": "https://subrouter.ai/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "grok-4.7",
          "sourceRefs": [
            "grokBuildProviderPresets.ts#L329-L340"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "sudocode",
      "name": "SudoCode",
      "aliases": [
        "SudoCode.chat",
        "SudoCode.us",
        "sudocode.chat",
        "api.sudocode.chat",
        "sudocode.us"
      ],
      "tags": [
        "third_party"
      ],
      "variants": [
        {
          "id": "sudocode--v1",
          "label": "Anthropic Messages",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.sudocode.chat",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L526-L544"
          ]
        },
        {
          "id": "sudocode--v2",
          "label": "Anthropic Bearer",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.sudocode.chat",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "sourceRefs": [
            "claudeProviderPresets.ts#L488-L508"
          ]
        },
        {
          "id": "sudocode--v3",
          "label": "Anthropic Messages",
          "protocol": "anthropic_messages",
          "baseUrl": "https://sudocode.us",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L545-L558"
          ]
        },
        {
          "id": "sudocode--v4",
          "label": "Anthropic Bearer",
          "protocol": "anthropic_messages",
          "baseUrl": "https://sudocode.us",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "sourceRefs": [
            "claudeProviderPresets.ts#L509-L524"
          ]
        },
        {
          "id": "sudocode--v5",
          "label": "OpenAI Responses · 完整根",
          "protocol": "openai_responses",
          "baseUrl": "https://api.sudocode.chat/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "gpt-6.1-sol",
          "sourceRefs": [
            "codexProviderPresets.ts#L874-L900",
            "piProviderPresets.ts#L693-L718",
            "hermesProviderPresets.ts#L667-L692",
            "openclawProviderPresets.ts#L1331-L1396",
            "opencodeProviderPresets.ts#L1212-L1264"
          ]
        },
        {
          "id": "sudocode--v6",
          "label": "OpenAI Responses · 完整根",
          "protocol": "openai_responses",
          "baseUrl": "https://sudocode.us/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "gpt-6.1-sol",
          "sourceRefs": [
            "codexProviderPresets.ts#L901-L923",
            "piProviderPresets.ts#L719-L741",
            "hermesProviderPresets.ts#L693-L711",
            "openclawProviderPresets.ts#L1397-L1423",
            "opencodeProviderPresets.ts#L1265-L1290"
          ]
        },
        {
          "id": "sudocode--v7",
          "label": "OpenAI Responses · 完整根 · grok-4.7",
          "protocol": "openai_responses",
          "baseUrl": "https://api.sudocode.chat/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "grok-4.7",
          "sourceRefs": [
            "grokBuildProviderPresets.ts#L263-L280"
          ]
        },
        {
          "id": "sudocode--v8",
          "label": "OpenAI Responses · 完整根 · grok-4.7",
          "protocol": "openai_responses",
          "baseUrl": "https://sudocode.us/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "grok-4.7",
          "sourceRefs": [
            "grokBuildProviderPresets.ts#L281-L293"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "sudocode-chat",
      "name": "SudoCode.chat",
      "aliases": [
        "sudocode.chat",
        "api.sudocode.chat"
      ],
      "tags": [
        "aggregator"
      ],
      "variants": [
        {
          "id": "sudocode-chat--v1",
          "label": "Gemini",
          "protocol": "gemini",
          "baseUrl": "https://api.sudocode.chat",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "gemini-3.8-flash",
          "sourceRefs": [
            "geminiProviderPresets.ts#L304-L328"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "sudocode-us",
      "name": "SudoCode.us",
      "aliases": [
        "sudocode.us"
      ],
      "tags": [
        "third_party"
      ],
      "variants": [
        {
          "id": "sudocode-us--v1",
          "label": "Gemini",
          "protocol": "gemini",
          "baseUrl": "https://sudocode.us",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "gemini-3.8-flash",
          "sourceRefs": [
            "geminiProviderPresets.ts#L329-L347"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "teamorouter",
      "name": "TeamoRouter",
      "aliases": [
        "TeamoRouter Claude",
        "teamorouter.com",
        "api.teamorouter.com"
      ],
      "tags": [
        "aggregator"
      ],
      "variants": [
        {
          "id": "teamorouter--v1",
          "label": "Anthropic Messages",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.teamorouter.com",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "claude-opus-5-5",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L736-L750",
            "piProviderPresets.ts#L945-L962",
            "hermesProviderPresets.ts#L945-L964",
            "openclawProviderPresets.ts#L1932-L2003"
          ]
        },
        {
          "id": "teamorouter--v2",
          "label": "Anthropic Bearer",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.teamorouter.com",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "sourceRefs": [
            "claudeProviderPresets.ts#L715-L731"
          ]
        },
        {
          "id": "teamorouter--v3",
          "label": "OpenAI Responses · 完整根",
          "protocol": "openai_responses",
          "baseUrl": "https://api.teamorouter.com/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "gpt-6.1-sol",
          "sourceRefs": [
            "codexProviderPresets.ts#L1105-L1121"
          ]
        },
        {
          "id": "teamorouter--v4",
          "label": "OpenAI Chat · 完整根",
          "protocol": "openai_chat",
          "baseUrl": "https://api.teamorouter.com/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "gpt-6.1-sol",
          "sourceRefs": [
            "piProviderPresets.ts#L921-L944",
            "hermesProviderPresets.ts#L921-L944",
            "openclawProviderPresets.ts#L1901-L1931",
            "opencodeProviderPresets.ts#L1606-L1641"
          ]
        },
        {
          "id": "teamorouter--v5",
          "label": "Gemini",
          "protocol": "gemini",
          "baseUrl": "https://api.teamorouter.com",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "gemini-3.8-flash",
          "sourceRefs": [
            "geminiProviderPresets.ts#L522-L544"
          ]
        },
        {
          "id": "teamorouter--v6",
          "label": "Anthropic Messages · 完整根",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.teamorouter.com/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "opencodeProviderPresets.ts#L1642-L1687"
          ]
        },
        {
          "id": "teamorouter--v7",
          "label": "OpenAI Responses · 完整根 · grok-4.7",
          "protocol": "openai_responses",
          "baseUrl": "https://api.teamorouter.com/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "grok-4.7",
          "sourceRefs": [
            "grokBuildProviderPresets.ts#L397-L409"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "teleai",
      "name": "XingChenAGI",
      "aliases": [
        "TeleAI",
        "telechat",
        "xing",
        "中国电信",
        "天翼",
        "星辰",
        "www.teleai.com.cn",
        "api-maas.teleai.com.cn"
      ],
      "tags": [
        "cn_official"
      ],
      "variants": [
        {
          "id": "teleai--v1",
          "label": "Anthropic Messages",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api-maas.teleai.com.cn",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L1780-L1796"
          ]
        },
        {
          "id": "teleai--v2",
          "label": "Anthropic Bearer",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api-maas.teleai.com.cn",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "defaultModel": "Xing4.1-Preview",
          "sourceRefs": [
            "claudeProviderPresets.ts#L1969-L1987"
          ]
        },
        {
          "id": "teleai--v3",
          "label": "OpenAI Responses · 完整根",
          "protocol": "openai_responses",
          "baseUrl": "https://api-maas.teleai.com.cn/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "Xing4.1-Preview",
          "sourceRefs": [
            "codexProviderPresets.ts#L3138-L3165"
          ]
        },
        {
          "id": "teleai--v4",
          "label": "OpenAI Chat · 完整根",
          "protocol": "openai_chat",
          "baseUrl": "https://api-maas.teleai.com.cn/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "Xing4.1-Preview",
          "sourceRefs": [
            "piProviderPresets.ts#L1741-L1760",
            "hermesProviderPresets.ts#L2360-L2383",
            "openclawProviderPresets.ts#L4299-L4339",
            "opencodeProviderPresets.ts#L3322-L3357"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "tencent-cloud",
      "name": "Tencent Cloud",
      "aliases": [
        "hunyuan",
        "Tencent Hunyuan",
        "Tencent Token Plan",
        "Tencent Token Plan (Intl)",
        "Tencent Token Plan Enterprise Lite",
        "Tencent Token Plan Enterprise Lite (Intl)",
        "Tencent Token Plan Enterprise Pro",
        "Tencent Token Plan Enterprise Pro (Intl)",
        "Tencent TokenHub",
        "Tencent TokenHub (Intl)",
        "Token Plan",
        "TokenHub",
        "混元",
        "腾讯",
        "腾讯云",
        "腾讯混元",
        "lkeap",
        "cloud.tencent.com",
        "api.lkeap.cloud.tencent.com",
        "www.tencentcloud.com",
        "tokenhub-intl.tencentcloudmaas.com",
        "tokenhub.tencentmaas.com"
      ],
      "tags": [
        "cn_official"
      ],
      "variants": [
        {
          "id": "tencent-cloud--v1",
          "label": "国内 · tokenPlan · Anthropic Messages",
          "region": "cn",
          "plan": "tokenPlan",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.lkeap.cloud.tencent.com/plan/anthropic",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L1362-L1383"
          ]
        },
        {
          "id": "tencent-cloud--v2",
          "label": "国内 · tokenPlan · Anthropic Bearer",
          "region": "cn",
          "plan": "tokenPlan",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.lkeap.cloud.tencent.com/plan/anthropic",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "defaultModel": "tc-code-latest",
          "sourceRefs": [
            "claudeProviderPresets.ts#L1365-L1394"
          ]
        },
        {
          "id": "tencent-cloud--v3",
          "label": "国际 · tokenPlan · Anthropic Messages",
          "region": "intl",
          "plan": "tokenPlan",
          "protocol": "anthropic_messages",
          "baseUrl": "https://tokenhub-intl.tencentcloudmaas.com/plan/anthropic",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L1384-L1402"
          ]
        },
        {
          "id": "tencent-cloud--v4",
          "label": "国际 · tokenPlan · Anthropic Bearer",
          "region": "intl",
          "plan": "tokenPlan",
          "protocol": "anthropic_messages",
          "baseUrl": "https://tokenhub-intl.tencentcloudmaas.com/plan/anthropic",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "defaultModel": "auto",
          "sourceRefs": [
            "claudeProviderPresets.ts#L1395-L1425"
          ]
        },
        {
          "id": "tencent-cloud--v5",
          "label": "国内 · enterprisePro · Anthropic Messages",
          "region": "cn",
          "plan": "enterprisePro",
          "protocol": "anthropic_messages",
          "baseUrl": "https://tokenhub.tencentmaas.com/plan/anthropic",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L1403-L1425"
          ]
        },
        {
          "id": "tencent-cloud--v6",
          "label": "国内 · enterprisePro · Anthropic Bearer",
          "region": "cn",
          "plan": "enterprisePro",
          "protocol": "anthropic_messages",
          "baseUrl": "https://tokenhub.tencentmaas.com/plan/anthropic",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "defaultModel": "auto",
          "sourceRefs": [
            "claudeProviderPresets.ts#L1426-L1456"
          ]
        },
        {
          "id": "tencent-cloud--v7",
          "label": "国际 · enterprisePro · Anthropic Messages",
          "region": "intl",
          "plan": "enterprisePro",
          "protocol": "anthropic_messages",
          "baseUrl": "https://tokenhub-intl.tencentcloudmaas.com/plan/anthropic",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L1426-L1448"
          ]
        },
        {
          "id": "tencent-cloud--v8",
          "label": "国际 · enterprisePro · Anthropic Bearer",
          "region": "intl",
          "plan": "enterprisePro",
          "protocol": "anthropic_messages",
          "baseUrl": "https://tokenhub-intl.tencentcloudmaas.com/plan/anthropic",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "defaultModel": "auto",
          "sourceRefs": [
            "claudeProviderPresets.ts#L1457-L1488"
          ]
        },
        {
          "id": "tencent-cloud--v9",
          "label": "国内 · enterpriseLite · Anthropic Messages",
          "region": "cn",
          "plan": "enterpriseLite",
          "protocol": "anthropic_messages",
          "baseUrl": "https://tokenhub.tencentmaas.com/plan/anthropic",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L1449-L1471"
          ]
        },
        {
          "id": "tencent-cloud--v10",
          "label": "国内 · enterpriseLite · Anthropic Bearer",
          "region": "cn",
          "plan": "enterpriseLite",
          "protocol": "anthropic_messages",
          "baseUrl": "https://tokenhub.tencentmaas.com/plan/anthropic",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "defaultModel": "auto",
          "sourceRefs": [
            "claudeProviderPresets.ts#L1489-L1517"
          ]
        },
        {
          "id": "tencent-cloud--v11",
          "label": "国际 · enterpriseLite · Anthropic Messages",
          "region": "intl",
          "plan": "enterpriseLite",
          "protocol": "anthropic_messages",
          "baseUrl": "https://tokenhub-intl.tencentcloudmaas.com/plan/anthropic",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L1472-L1494"
          ]
        },
        {
          "id": "tencent-cloud--v12",
          "label": "国际 · enterpriseLite · Anthropic Bearer",
          "region": "intl",
          "plan": "enterpriseLite",
          "protocol": "anthropic_messages",
          "baseUrl": "https://tokenhub-intl.tencentcloudmaas.com/plan/anthropic",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "defaultModel": "auto",
          "sourceRefs": [
            "claudeProviderPresets.ts#L1518-L1548"
          ]
        },
        {
          "id": "tencent-cloud--v13",
          "label": "国内 · payg · OpenAI Responses · 完整根",
          "region": "cn",
          "plan": "payg",
          "protocol": "openai_responses",
          "baseUrl": "https://tokenhub.tencentmaas.com/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "hy3",
          "sourceRefs": [
            "codexProviderPresets.ts#L2365-L2427"
          ]
        },
        {
          "id": "tencent-cloud--v14",
          "label": "国内 · tokenPlan · OpenAI Chat · 完整根",
          "region": "cn",
          "plan": "tokenPlan",
          "protocol": "openai_chat",
          "baseUrl": "https://api.lkeap.cloud.tencent.com/plan/v3",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "tc-code-latest",
          "sourceRefs": [
            "piProviderPresets.ts#L2761-L2795",
            "hermesProviderPresets.ts#L1863-L1898",
            "openclawProviderPresets.ts#L3201-L3322",
            "opencodeProviderPresets.ts#L2589-L2639"
          ]
        },
        {
          "id": "tencent-cloud--v15",
          "label": "国际 · tokenPlan · OpenAI Chat · 完整根",
          "region": "intl",
          "plan": "tokenPlan",
          "protocol": "openai_chat",
          "baseUrl": "https://tokenhub-intl.tencentcloudmaas.com/plan/v3",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "auto",
          "sourceRefs": [
            "piProviderPresets.ts#L2796-L2827",
            "hermesProviderPresets.ts#L1899-L1928",
            "openclawProviderPresets.ts#L3323-L3412",
            "opencodeProviderPresets.ts#L2640-L2685"
          ]
        },
        {
          "id": "tencent-cloud--v16",
          "label": "国内 · enterprisePro · OpenAI Chat · 完整根",
          "region": "cn",
          "plan": "enterprisePro",
          "protocol": "openai_chat",
          "baseUrl": "https://tokenhub.tencentmaas.com/plan/v3",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "auto",
          "sourceRefs": [
            "piProviderPresets.ts#L2828-L2886",
            "hermesProviderPresets.ts#L1929-L1969",
            "openclawProviderPresets.ts#L3413-L3579",
            "opencodeProviderPresets.ts#L2686-L2744"
          ]
        },
        {
          "id": "tencent-cloud--v17",
          "label": "国际 · enterprisePro · OpenAI Chat · 完整根",
          "region": "intl",
          "plan": "enterprisePro",
          "protocol": "openai_chat",
          "baseUrl": "https://tokenhub-intl.tencentcloudmaas.com/plan/v3",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "auto",
          "sourceRefs": [
            "piProviderPresets.ts#L2887-L2941",
            "hermesProviderPresets.ts#L1970-L2005",
            "openclawProviderPresets.ts#L3580-L3704",
            "opencodeProviderPresets.ts#L2745-L2798"
          ]
        },
        {
          "id": "tencent-cloud--v18",
          "label": "国内 · enterpriseLite · OpenAI Chat · 完整根",
          "region": "cn",
          "plan": "enterpriseLite",
          "protocol": "openai_chat",
          "baseUrl": "https://tokenhub.tencentmaas.com/plan/v3",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "auto",
          "sourceRefs": [
            "piProviderPresets.ts#L2942-L2960",
            "hermesProviderPresets.ts#L2006-L2030",
            "openclawProviderPresets.ts#L3705-L3742",
            "opencodeProviderPresets.ts#L2799-L2832"
          ]
        },
        {
          "id": "tencent-cloud--v19",
          "label": "国际 · enterpriseLite · OpenAI Chat · 完整根",
          "region": "intl",
          "plan": "enterpriseLite",
          "protocol": "openai_chat",
          "baseUrl": "https://tokenhub-intl.tencentcloudmaas.com/plan/v3",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "auto",
          "sourceRefs": [
            "piProviderPresets.ts#L2961-L2979",
            "hermesProviderPresets.ts#L2031-L2056",
            "openclawProviderPresets.ts#L3743-L3781",
            "opencodeProviderPresets.ts#L2833-L2867"
          ]
        },
        {
          "id": "tencent-cloud--v20",
          "label": "国内 · payg · OpenAI Chat · 完整根",
          "region": "cn",
          "plan": "payg",
          "protocol": "openai_chat",
          "baseUrl": "https://tokenhub.tencentmaas.com/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "piProviderPresets.ts#L2985-L3057"
          ]
        },
        {
          "id": "tencent-cloud--v21",
          "label": "国际 · payg · OpenAI Chat · 完整根",
          "region": "intl",
          "plan": "payg",
          "protocol": "openai_chat",
          "baseUrl": "https://tokenhub-intl.tencentcloudmaas.com/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "piProviderPresets.ts#L3058-L3137"
          ]
        }
      ],
      "restrictedEntries": [
        {
          "id": "tencent-cloud--r1",
          "label": "Tencent Token Plan (codex)",
          "category": "adapter_required",
          "endpointTemplate": "https://api.lkeap.cloud.tencent.com/plan/v3",
          "reason": "依赖requires_openai_auth=true，无法直接按标准静态 API Key 模板映射，请改用同厂标准静态 Key 变体或自定义配置。",
          "sourceRefs": [
            "codexProviderPresets.ts#L2428-L2526"
          ]
        },
        {
          "id": "tencent-cloud--r2",
          "label": "Tencent Token Plan (Intl) (codex)",
          "category": "adapter_required",
          "endpointTemplate": "https://tokenhub-intl.tencentcloudmaas.com/plan/v3",
          "reason": "依赖requires_openai_auth=true，无法直接按标准静态 API Key 模板映射，请改用同厂标准静态 Key 变体或自定义配置。",
          "sourceRefs": [
            "codexProviderPresets.ts#L2527-L2595",
            "codexProviderPresets.ts#L2735-L2843",
            "codexProviderPresets.ts#L2892-L2939"
          ]
        },
        {
          "id": "tencent-cloud--r3",
          "label": "Tencent Token Plan Enterprise Pro (codex)",
          "category": "adapter_required",
          "endpointTemplate": "https://tokenhub.tencentmaas.com/plan/v3",
          "reason": "依赖requires_openai_auth=true，无法直接按标准静态 API Key 模板映射，请改用同厂标准静态 Key 变体或自定义配置。",
          "sourceRefs": [
            "codexProviderPresets.ts#L2596-L2734",
            "codexProviderPresets.ts#L2844-L2891"
          ]
        }
      ]
    },
    {
      "id": "therouter",
      "name": "TheRouter",
      "aliases": [
        "therouter.ai",
        "api.therouter.ai"
      ],
      "tags": [
        "aggregator"
      ],
      "variants": [
        {
          "id": "therouter--v1",
          "label": "Anthropic Messages",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.therouter.ai",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L1944-L1960"
          ]
        },
        {
          "id": "therouter--v2",
          "label": "Anthropic Bearer",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.therouter.ai",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "defaultModel": "anthropic/claude-sonnet-5-5",
          "sourceRefs": [
            "claudeProviderPresets.ts#L2140-L2158"
          ]
        },
        {
          "id": "therouter--v3",
          "label": "OpenAI Responses · 完整根",
          "protocol": "openai_responses",
          "baseUrl": "https://api.therouter.ai/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "openai/gpt-6.1-sol",
          "sourceRefs": [
            "codexProviderPresets.ts#L4769-L4782"
          ]
        },
        {
          "id": "therouter--v4",
          "label": "OpenAI Chat · 完整根",
          "protocol": "openai_chat",
          "baseUrl": "https://api.therouter.ai/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "openai/gpt-6.1-sol",
          "sourceRefs": [
            "piProviderPresets.ts#L2033-L2066",
            "hermesProviderPresets.ts#L2522-L2544",
            "openclawProviderPresets.ts#L4677-L4757",
            "opencodeProviderPresets.ts#L3786-L3826"
          ]
        },
        {
          "id": "therouter--v5",
          "label": "Gemini",
          "protocol": "gemini",
          "baseUrl": "https://api.therouter.ai",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "gemini-3.8-flash",
          "sourceRefs": [
            "geminiProviderPresets.ts#L979-L995"
          ]
        },
        {
          "id": "therouter--v6",
          "label": "OpenAI Responses · 完整根 · xai/grok-4.7",
          "protocol": "openai_responses",
          "baseUrl": "https://api.therouter.ai/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "xai/grok-4.7",
          "sourceRefs": [
            "grokBuildProviderPresets.ts#L721-L735"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "together-ai",
      "name": "Together AI",
      "aliases": [
        "together.ai",
        "api.together.xyz"
      ],
      "tags": [
        "aggregator"
      ],
      "variants": [
        {
          "id": "together-ai--v1",
          "label": "OpenAI Chat · 完整根",
          "protocol": "openai_chat",
          "baseUrl": "https://api.together.xyz/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "Qwen/Qwen3.7-Max",
          "sourceRefs": [
            "hermesProviderPresets.ts#L1743-L1787"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "tokenfactory",
      "name": "TokenFactory",
      "aliases": [
        "factory",
        "token",
        "詞元工廠",
        "词元工厂",
        "tokenfactory.cn",
        "api.tokenfactory.cn"
      ],
      "tags": [
        "aggregator"
      ],
      "variants": [
        {
          "id": "tokenfactory--v1",
          "label": "Anthropic Messages",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.tokenfactory.cn/anthropic",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L475-L494"
          ]
        },
        {
          "id": "tokenfactory--v2",
          "label": "Anthropic Bearer",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.tokenfactory.cn/anthropic",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "defaultModel": "glm-5.3",
          "sourceRefs": [
            "claudeProviderPresets.ts#L430-L455"
          ]
        },
        {
          "id": "tokenfactory--v3",
          "label": "OpenAI Responses · 完整根",
          "protocol": "openai_responses",
          "baseUrl": "https://api.tokenfactory.cn/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "glm-5.3",
          "sourceRefs": [
            "codexProviderPresets.ts#L724-L782"
          ]
        },
        {
          "id": "tokenfactory--v4",
          "label": "OpenAI Chat · 完整根",
          "protocol": "openai_chat",
          "baseUrl": "https://api.tokenfactory.cn/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "glm-5.3",
          "sourceRefs": [
            "piProviderPresets.ts#L612-L654",
            "hermesProviderPresets.ts#L595-L628",
            "openclawProviderPresets.ts#L1155-L1237",
            "opencodeProviderPresets.ts#L1101-L1164"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "tokenflux",
      "name": "TokenFlux",
      "aliases": [
        "tokenflux.com"
      ],
      "tags": [
        "aggregator"
      ],
      "variants": [
        {
          "id": "tokenflux--v1",
          "label": "Anthropic Messages",
          "protocol": "anthropic_messages",
          "baseUrl": "https://tokenflux.com",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "claude-opus-5-5",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L2613-L2629",
            "piProviderPresets.ts#L3257-L3271",
            "hermesProviderPresets.ts#L3572-L3588",
            "openclawProviderPresets.ts#L6595-L6625"
          ]
        },
        {
          "id": "tokenflux--v2",
          "label": "Anthropic Bearer",
          "protocol": "anthropic_messages",
          "baseUrl": "https://tokenflux.com",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "sourceRefs": [
            "claudeProviderPresets.ts#L3222-L3235"
          ]
        },
        {
          "id": "tokenflux--v3",
          "label": "OpenAI Responses · 完整根",
          "protocol": "openai_responses",
          "baseUrl": "https://tokenflux.com/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "gpt-6.1-sol",
          "sourceRefs": [
            "codexProviderPresets.ts#L5052-L5068"
          ]
        },
        {
          "id": "tokenflux--v4",
          "label": "Gemini",
          "protocol": "gemini",
          "baseUrl": "https://tokenflux.com",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "gemini-3.8-flash",
          "sourceRefs": [
            "geminiProviderPresets.ts#L1093-L1109"
          ]
        },
        {
          "id": "tokenflux--v5",
          "label": "Anthropic Messages · 完整根",
          "protocol": "anthropic_messages",
          "baseUrl": "https://tokenflux.com/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "opencodeProviderPresets.ts#L4502-L4525"
          ]
        },
        {
          "id": "tokenflux--v6",
          "label": "OpenAI Responses · 完整根 · grok-4.7",
          "protocol": "openai_responses",
          "baseUrl": "https://tokenflux.com/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "grok-4.7",
          "sourceRefs": [
            "grokBuildProviderPresets.ts#L802-L814"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "tokenplus",
      "name": "TokenPlus",
      "aliases": [
        "www.tokenplus.cn",
        "api.tokenplus.cn"
      ],
      "tags": [
        "aggregator"
      ],
      "variants": [
        {
          "id": "tokenplus--v1",
          "label": "Anthropic Messages",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.tokenplus.cn",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "deepseek/deepseek-v4.1-flash-1017",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L151-L184",
            "claudeProviderPresets.ts#L78-L98"
          ]
        },
        {
          "id": "tokenplus--v2",
          "label": "OpenAI Chat · 完整根",
          "protocol": "openai_chat",
          "baseUrl": "https://api.tokenplus.cn/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "deepseek/deepseek-v4.1-flash-1017",
          "sourceRefs": [
            "codexProviderPresets.ts#L5095-L5130",
            "piProviderPresets.ts#L316-L348",
            "hermesProviderPresets.ts#L254-L276",
            "openclawProviderPresets.ts#L655-L676",
            "opencodeProviderPresets.ts#L639-L660"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "tu-zi",
      "name": "Tu-zi",
      "aliases": [
        "tuzi",
        "兔子",
        "兔子api",
        "api.tu-zi.com"
      ],
      "tags": [
        "aggregator"
      ],
      "variants": [
        {
          "id": "tu-zi--v1",
          "label": "Anthropic Messages",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.tu-zi.com",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "claude-opus-5-5",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L1175-L1192",
            "claudeProviderPresets.ts#L1200-L1221",
            "piProviderPresets.ts#L3138-L3153",
            "hermesProviderPresets.ts#L1578-L1595",
            "openclawProviderPresets.ts#L2944-L2975"
          ]
        },
        {
          "id": "tu-zi--v2",
          "label": "OpenAI Responses · 完整根",
          "protocol": "openai_responses",
          "baseUrl": "https://api.tu-zi.com/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "gpt-6.1-sol",
          "sourceRefs": [
            "codexProviderPresets.ts#L1680-L1699"
          ]
        },
        {
          "id": "tu-zi--v3",
          "label": "Gemini",
          "protocol": "gemini",
          "baseUrl": "https://api.tu-zi.com",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "gemini-3.8-flash",
          "sourceRefs": [
            "geminiProviderPresets.ts#L885-L908"
          ]
        },
        {
          "id": "tu-zi--v4",
          "label": "Anthropic Messages · 完整根",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.tu-zi.com/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "opencodeProviderPresets.ts#L2388-L2412"
          ]
        },
        {
          "id": "tu-zi--v5",
          "label": "OpenAI Responses · 完整根 · grok-4.7",
          "protocol": "openai_responses",
          "baseUrl": "https://api.tu-zi.com/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "grok-4.7",
          "sourceRefs": [
            "grokBuildProviderPresets.ts#L611-L627"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "vercel-ai-gateway",
      "name": "Vercel AI Gateway",
      "aliases": [
        "vercel.com",
        "ai-gateway.vercel.sh"
      ],
      "tags": [
        "aggregator"
      ],
      "variants": [
        {
          "id": "vercel-ai-gateway--v1",
          "label": "Anthropic Messages",
          "protocol": "anthropic_messages",
          "baseUrl": "https://ai-gateway.vercel.sh/claude-code",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L2146-L2167"
          ]
        },
        {
          "id": "vercel-ai-gateway--v2",
          "label": "Anthropic Bearer",
          "protocol": "anthropic_messages",
          "baseUrl": "https://ai-gateway.vercel.sh/claude-code",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "defaultModel": "anthropic/claude-sonnet-5.5",
          "sourceRefs": [
            "claudeProviderPresets.ts#L2424-L2452"
          ]
        },
        {
          "id": "vercel-ai-gateway--v3",
          "label": "OpenAI Responses · 完整根",
          "protocol": "openai_responses",
          "baseUrl": "https://ai-gateway.vercel.sh/codex/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "openai/gpt-6-astra",
          "sourceRefs": [
            "codexProviderPresets.ts#L3946-L4016"
          ]
        },
        {
          "id": "vercel-ai-gateway--v4",
          "label": "OpenAI Chat · 完整根",
          "protocol": "openai_chat",
          "baseUrl": "https://ai-gateway.vercel.sh/coding-agent/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "anthropic/claude-sonnet-5.5",
          "sourceRefs": [
            "piProviderPresets.ts#L2342-L2385",
            "hermesProviderPresets.ts#L2890-L2960",
            "openclawProviderPresets.ts#L5332-L5446"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "vllm",
      "name": "vLLM",
      "aliases": [
        "vllm.ai",
        "localhost"
      ],
      "tags": [
        "local"
      ],
      "variants": [],
      "restrictedEntries": [
        {
          "id": "vllm--r1",
          "label": "vLLM (anthropic_messages)",
          "category": "adapter_required",
          "endpointTemplate": "http://localhost:8000",
          "reason": "本地或自托管实例（host/端口/可选密钥因部署而异），请核对本地地址后使用自定义模式填写。",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L2072-L2092",
            "claudeProviderPresets.ts#L2328-L2362"
          ]
        },
        {
          "id": "vllm--r2",
          "label": "vLLM (openai_responses)",
          "category": "adapter_required",
          "endpointTemplate": "http://localhost:8000/v1",
          "reason": "本地或自托管实例（host/端口/可选密钥因部署而异），请核对本地地址后使用自定义模式填写。",
          "sourceRefs": [
            "codexProviderPresets.ts#L3798-L3845",
            "piProviderPresets.ts#L2251-L2275",
            "hermesProviderPresets.ts#L2789-L2822",
            "openclawProviderPresets.ts#L5168-L5214",
            "opencodeProviderPresets.ts#L4199-L4238"
          ]
        },
        {
          "id": "vllm--r3",
          "label": "vLLM (openai_chat)",
          "category": "adapter_required",
          "endpointTemplate": "http://localhost:8000/v1/chat/completions",
          "reason": "本地或自托管实例（host/端口/可选密钥因部署而异），请核对本地地址后使用自定义模式填写。",
          "sourceRefs": [
            "piProviderPresets.ts#L2251-L2275"
          ]
        }
      ]
    },
    {
      "id": "volcengine",
      "name": "Volcengine",
      "aliases": [
        "ark",
        "doubao",
        "volcengine",
        "Volcengine Ark",
        "Volcengine Doubao",
        "字节",
        "方舟",
        "火山",
        "火山 Agent Plan",
        "火山 Coding Plan",
        "火山引擎",
        "豆包",
        "火山方舟",
        "volces",
        "www.volcengine.com",
        "ark.cn-beijing.volces.com",
        "console.volcengine.com"
      ],
      "tags": [
        "cn_official"
      ],
      "variants": [
        {
          "id": "volcengine--v1",
          "label": "agentPlan · Anthropic Messages",
          "plan": "agentPlan",
          "protocol": "anthropic_messages",
          "baseUrl": "https://ark.cn-beijing.volces.com/api/plan",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "ark-code-latest",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L784-L805",
            "hermesProviderPresets.ts#L1026-L1052"
          ]
        },
        {
          "id": "volcengine--v2",
          "label": "agentPlan · Anthropic Bearer",
          "plan": "agentPlan",
          "protocol": "anthropic_messages",
          "baseUrl": "https://ark.cn-beijing.volces.com/api/plan",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "defaultModel": "ark-code-latest",
          "sourceRefs": [
            "claudeProviderPresets.ts#L769-L792"
          ]
        },
        {
          "id": "volcengine--v3",
          "label": "codingPlan · Anthropic Messages",
          "plan": "codingPlan",
          "protocol": "anthropic_messages",
          "baseUrl": "https://ark.cn-beijing.volces.com/api/coding",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "ark-code-latest",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L806-L827",
            "hermesProviderPresets.ts#L1053-L1079"
          ]
        },
        {
          "id": "volcengine--v4",
          "label": "codingPlan · Anthropic Bearer",
          "plan": "codingPlan",
          "protocol": "anthropic_messages",
          "baseUrl": "https://ark.cn-beijing.volces.com/api/coding",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "defaultModel": "ark-code-latest",
          "sourceRefs": [
            "claudeProviderPresets.ts#L793-L816"
          ]
        },
        {
          "id": "volcengine--v5",
          "label": "payg · Anthropic Messages",
          "plan": "payg",
          "protocol": "anthropic_messages",
          "baseUrl": "https://ark.cn-beijing.volces.com/api/compatible",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "doubao-seed-2-1-pro-260915",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L848-L870",
            "hermesProviderPresets.ts#L1105-L1137"
          ]
        },
        {
          "id": "volcengine--v6",
          "label": "payg · Anthropic Bearer",
          "plan": "payg",
          "protocol": "anthropic_messages",
          "baseUrl": "https://ark.cn-beijing.volces.com/api/compatible",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "defaultModel": "doubao-seed-2-1-pro-260915",
          "sourceRefs": [
            "claudeProviderPresets.ts#L840-L864"
          ]
        },
        {
          "id": "volcengine--v7",
          "label": "agentPlan · OpenAI Chat · 完整根",
          "plan": "agentPlan",
          "protocol": "openai_chat",
          "baseUrl": "https://ark.cn-beijing.volces.com/api/plan/v3",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "piProviderPresets.ts#L1011-L1032",
            "openclawProviderPresets.ts#L2120-L2152",
            "opencodeProviderPresets.ts#L1758-L1788"
          ]
        },
        {
          "id": "volcengine--v8",
          "label": "codingPlan · OpenAI Chat · 完整根",
          "plan": "codingPlan",
          "protocol": "openai_chat",
          "baseUrl": "https://ark.cn-beijing.volces.com/api/coding/v3",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "piProviderPresets.ts#L1033-L1054",
            "openclawProviderPresets.ts#L2153-L2185",
            "opencodeProviderPresets.ts#L1789-L1819"
          ]
        },
        {
          "id": "volcengine--v9",
          "label": "payg · OpenAI Chat · 完整根",
          "plan": "payg",
          "protocol": "openai_chat",
          "baseUrl": "https://ark.cn-beijing.volces.com/api/v3",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "piProviderPresets.ts#L1075-L1101",
            "openclawProviderPresets.ts#L2217-L2257",
            "opencodeProviderPresets.ts#L1849-L1885"
          ]
        }
      ],
      "restrictedEntries": [
        {
          "id": "volcengine--r1",
          "label": "火山 Agent Plan (codex)",
          "category": "adapter_required",
          "endpointTemplate": "https://ark.cn-beijing.volces.com/api/plan/v3",
          "reason": "依赖requires_openai_auth=true，无法直接按标准静态 API Key 模板映射，请改用同厂标准静态 Key 变体或自定义配置。",
          "sourceRefs": [
            "codexProviderPresets.ts#L1170-L1208"
          ]
        },
        {
          "id": "volcengine--r2",
          "label": "火山 Coding Plan (codex)",
          "category": "adapter_required",
          "endpointTemplate": "https://ark.cn-beijing.volces.com/api/coding/v3",
          "reason": "依赖requires_openai_auth=true，无法直接按标准静态 API Key 模板映射，请改用同厂标准静态 Key 变体或自定义配置。",
          "sourceRefs": [
            "codexProviderPresets.ts#L1209-L1245"
          ]
        },
        {
          "id": "volcengine--r3",
          "label": "Volcengine Doubao (codex)",
          "category": "adapter_required",
          "endpointTemplate": "https://ark.cn-beijing.volces.com/api/v3",
          "reason": "依赖requires_openai_auth=true，无法直接按标准静态 API Key 模板映射，请改用同厂标准静态 Key 变体或自定义配置。",
          "sourceRefs": [
            "codexProviderPresets.ts#L1283-L1319"
          ]
        }
      ]
    },
    {
      "id": "workbuddy",
      "name": "WorkBuddy 官方登录",
      "aliases": [],
      "tags": [
        "official"
      ],
      "variants": [],
      "restrictedEntries": [
        {
          "id": "workbuddy--r1",
          "label": "WorkBuddy 官方登录",
          "category": "oauth",
          "reason": "依赖产品登录或托管 OAuth，当前不支持直接 API Key 预设，请使用对应官方登录方式。",
          "sourceRefs": [
            "workbuddyProviderPresets.ts#L224-L232"
          ]
        }
      ]
    },
    {
      "id": "xai-grok",
      "name": "xAI (Grok)",
      "aliases": [
        "grok",
        "Grok",
        "Grok Official",
        "xAI",
        "xAI (Grok) OAuth",
        "x.ai",
        "api.x.ai"
      ],
      "tags": [
        "official",
        "third_party"
      ],
      "variants": [
        {
          "id": "xai-grok--v1",
          "label": "OpenAI Responses · 完整根",
          "protocol": "openai_responses",
          "baseUrl": "https://api.x.ai/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "grok-4.7",
          "sourceRefs": [
            "codexProviderPresets.ts#L3484-L3525",
            "grokBuildProviderPresets.ts#L628-L639"
          ]
        }
      ],
      "restrictedEntries": [
        {
          "id": "xai-grok--r1",
          "label": "xAI (Grok)",
          "category": "oauth",
          "endpointTemplate": "https://api.x.ai/v1",
          "reason": "依赖产品登录或托管 OAuth，当前 PCC 暂不支持 xAI (Grok) OAuth 登录，请改用对应官方登录方式或静态 API Key 变体。",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L1288-L1300",
            "claudeProviderPresets.ts#L2848-L2870",
            "codexProviderPresets.ts#L3526-L3569"
          ]
        },
        {
          "id": "xai-grok--r3",
          "label": "Grok Official",
          "category": "oauth",
          "reason": "依赖产品登录或托管 OAuth，当前 PCC 暂不支持 xAI (Grok) OAuth 登录，请改用对应官方登录方式或静态 API Key 变体。",
          "sourceRefs": [
            "grokBuildProviderPresets.ts#L52-L61"
          ]
        }
      ]
    },
    {
      "id": "xiaomi-mimo",
      "name": "Xiaomi MiMo",
      "aliases": [
        "MiMo",
        "Xiaomi MiMo Token Plan (China)",
        "小米",
        "platform.xiaomimimo.com",
        "api.xiaomimimo.com",
        "token-plan-cn.xiaomimimo.com"
      ],
      "tags": [
        "cn_official"
      ],
      "variants": [
        {
          "id": "xiaomi-mimo--v1",
          "label": "payg · Anthropic Messages",
          "plan": "payg",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.xiaomimimo.com/anthropic",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L2421-L2439"
          ]
        },
        {
          "id": "xiaomi-mimo--v2",
          "label": "payg · Anthropic Bearer",
          "plan": "payg",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.xiaomimimo.com/anthropic",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "defaultModel": "mimo-v2.6-pro",
          "sourceRefs": [
            "claudeProviderPresets.ts#L2933-L2952"
          ]
        },
        {
          "id": "xiaomi-mimo--v3",
          "label": "tokenPlan · Anthropic Messages",
          "plan": "tokenPlan",
          "protocol": "anthropic_messages",
          "baseUrl": "https://token-plan-cn.xiaomimimo.com/anthropic",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L2440-L2458"
          ]
        },
        {
          "id": "xiaomi-mimo--v4",
          "label": "tokenPlan · Anthropic Bearer",
          "plan": "tokenPlan",
          "protocol": "anthropic_messages",
          "baseUrl": "https://token-plan-cn.xiaomimimo.com/anthropic",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "defaultModel": "mimo-v2.6-pro",
          "sourceRefs": [
            "claudeProviderPresets.ts#L2953-L2972"
          ]
        },
        {
          "id": "xiaomi-mimo--v5",
          "label": "OpenAI Chat · 完整根",
          "protocol": "openai_chat",
          "baseUrl": "https://api.xiaomimimo.com/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "mimo-v2.6-pro",
          "sourceRefs": [
            "codebuddyProviderPresets.ts#L82-L97"
          ]
        },
        {
          "id": "xiaomi-mimo--v6",
          "label": "payg · OpenAI Responses · 完整根",
          "plan": "payg",
          "protocol": "openai_responses",
          "baseUrl": "https://api.xiaomimimo.com/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "mimo-v2.6-pro",
          "sourceRefs": [
            "codexProviderPresets.ts#L3274-L3327"
          ]
        },
        {
          "id": "xiaomi-mimo--v7",
          "label": "tokenPlan · OpenAI Responses · 完整根",
          "plan": "tokenPlan",
          "protocol": "openai_responses",
          "baseUrl": "https://token-plan-cn.xiaomimimo.com/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "mimo-v2.6-pro",
          "sourceRefs": [
            "codexProviderPresets.ts#L3328-L3371"
          ]
        },
        {
          "id": "xiaomi-mimo--v8",
          "label": "payg · OpenAI Chat · 完整根",
          "plan": "payg",
          "protocol": "openai_chat",
          "baseUrl": "https://api.xiaomimimo.com/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "mimo-v2.6-pro",
          "sourceRefs": [
            "piProviderPresets.ts#L1824-L1856",
            "hermesProviderPresets.ts#L3370-L3401",
            "openclawProviderPresets.ts#L4371-L4425",
            "opencodeProviderPresets.ts#L3446-L3491"
          ]
        },
        {
          "id": "xiaomi-mimo--v9",
          "label": "tokenPlan · OpenAI Chat · 完整根",
          "plan": "tokenPlan",
          "protocol": "openai_chat",
          "baseUrl": "https://token-plan-cn.xiaomimimo.com/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "mimo-v2.6-pro",
          "sourceRefs": [
            "piProviderPresets.ts#L1857-L1883",
            "hermesProviderPresets.ts#L3402-L3428",
            "openclawProviderPresets.ts#L4426-L4478",
            "opencodeProviderPresets.ts#L3492-L3531"
          ]
        },
        {
          "id": "xiaomi-mimo--v10",
          "label": "Anthropic Messages",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.xiaomimimo.com/anthropic",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "zcodeProviderPresets.ts#L223-L251"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "xycai",
      "name": "XycAi",
      "aliases": [
        "xycai.us",
        "apicdn.xycai.us"
      ],
      "tags": [
        "aggregator"
      ],
      "variants": [
        {
          "id": "xycai--v1",
          "label": "Anthropic Messages",
          "protocol": "anthropic_messages",
          "baseUrl": "https://apicdn.xycai.us",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L1095-L1108",
            "claudeProviderPresets.ts#L1107-L1124"
          ]
        },
        {
          "id": "xycai--v2",
          "label": "OpenAI Responses · 完整根",
          "protocol": "openai_responses",
          "baseUrl": "https://apicdn.xycai.us/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "gpt-6.1-sol",
          "sourceRefs": [
            "codexProviderPresets.ts#L1589-L1607"
          ]
        },
        {
          "id": "xycai--v3",
          "label": "Gemini",
          "protocol": "gemini",
          "baseUrl": "https://apicdn.xycai.us",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "gemini-3.8-flash",
          "sourceRefs": [
            "geminiProviderPresets.ts#L755-L774"
          ]
        },
        {
          "id": "xycai--v4",
          "label": "OpenAI Chat · 完整根",
          "protocol": "openai_chat",
          "baseUrl": "https://apicdn.xycai.us/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "gpt-6.1-sol",
          "sourceRefs": [
            "hermesProviderPresets.ts#L1447-L1465",
            "openclawProviderPresets.ts#L2717-L2746",
            "opencodeProviderPresets.ts#L2186-L2211"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "yylx",
      "name": "YYLX",
      "aliases": [
        "yylx.io",
        "鱼鱼连线",
        "app.yylx.io"
      ],
      "tags": [
        "aggregator"
      ],
      "variants": [
        {
          "id": "yylx--v1",
          "label": "Anthropic Messages",
          "protocol": "anthropic_messages",
          "baseUrl": "https://app.yylx.io",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "claude-opus-5-5",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L2591-L2612",
            "piProviderPresets.ts#L3241-L3256",
            "hermesProviderPresets.ts#L3554-L3571",
            "openclawProviderPresets.ts#L6563-L6594"
          ]
        },
        {
          "id": "yylx--v2",
          "label": "Anthropic Bearer",
          "protocol": "anthropic_messages",
          "baseUrl": "https://app.yylx.io",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "sourceRefs": [
            "claudeProviderPresets.ts#L3203-L3221"
          ]
        },
        {
          "id": "yylx--v3",
          "label": "OpenAI Responses · 完整根",
          "protocol": "openai_responses",
          "baseUrl": "https://app.yylx.io/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "gpt-6.1-sol",
          "sourceRefs": [
            "codexProviderPresets.ts#L5033-L5051"
          ]
        },
        {
          "id": "yylx--v4",
          "label": "Gemini",
          "protocol": "gemini",
          "baseUrl": "https://app.yylx.io",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "gemini-3.8-flash",
          "sourceRefs": [
            "geminiProviderPresets.ts#L1071-L1092"
          ]
        },
        {
          "id": "yylx--v5",
          "label": "Anthropic Messages · 完整根",
          "protocol": "anthropic_messages",
          "baseUrl": "https://app.yylx.io/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "opencodeProviderPresets.ts#L4477-L4501"
          ]
        },
        {
          "id": "yylx--v6",
          "label": "OpenAI Responses · 完整根 · grok-4.7",
          "protocol": "openai_responses",
          "baseUrl": "https://app.yylx.io/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "grok-4.7",
          "sourceRefs": [
            "grokBuildProviderPresets.ts#L787-L801"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "zhipu-glm",
      "name": "Zhipu GLM",
      "aliases": [
        "BigModel",
        "bigmodel",
        "BigModel API Key",
        "chatglm",
        "glm",
        "z.ai",
        "Z.AI",
        "Z.ai API Key",
        "Zhipu GLM en",
        "智谱",
        "智谱清言",
        "GLM",
        "open.bigmodel.cn",
        "api.z.ai"
      ],
      "tags": [
        "cn_official"
      ],
      "variants": [
        {
          "id": "zhipu-glm--v1",
          "label": "国内 · Anthropic Messages",
          "region": "cn",
          "protocol": "anthropic_messages",
          "baseUrl": "https://open.bigmodel.cn/api/anthropic",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L1495-L1508"
          ]
        },
        {
          "id": "zhipu-glm--v2",
          "label": "国内 · Anthropic Bearer",
          "region": "cn",
          "protocol": "anthropic_messages",
          "baseUrl": "https://open.bigmodel.cn/api/anthropic",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "defaultModel": "glm-5.3",
          "sourceRefs": [
            "claudeProviderPresets.ts#L1549-L1568"
          ]
        },
        {
          "id": "zhipu-glm--v3",
          "label": "国际 · Anthropic Messages",
          "region": "intl",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.z.ai/api/anthropic",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L1509-L1522"
          ]
        },
        {
          "id": "zhipu-glm--v4",
          "label": "国际 · Anthropic Bearer",
          "region": "intl",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.z.ai/api/anthropic",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "defaultModel": "glm-5.3",
          "sourceRefs": [
            "claudeProviderPresets.ts#L1569-L1588"
          ]
        },
        {
          "id": "zhipu-glm--v5",
          "label": "国内 · OpenAI Responses · 完整根",
          "region": "cn",
          "protocol": "openai_responses",
          "baseUrl": "https://open.bigmodel.cn/api/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "glm-5.3",
          "sourceRefs": [
            "codexProviderPresets.ts#L1845-L1909"
          ]
        },
        {
          "id": "zhipu-glm--v6",
          "label": "国际 · OpenAI Responses · 完整根",
          "region": "intl",
          "protocol": "openai_responses",
          "baseUrl": "https://api.z.ai/api/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "glm-5.3",
          "sourceRefs": [
            "codexProviderPresets.ts#L1910-L1951"
          ]
        },
        {
          "id": "zhipu-glm--v7",
          "label": "国内 · OpenAI Chat · 完整根",
          "region": "cn",
          "protocol": "openai_chat",
          "baseUrl": "https://open.bigmodel.cn/api/coding/paas/v4",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "glm-5.3",
          "sourceRefs": [
            "piProviderPresets.ts#L1452-L1469",
            "hermesProviderPresets.ts#L1823-L1842",
            "openclawProviderPresets.ts#L3135-L3167",
            "opencodeProviderPresets.ts#L2523-L2555"
          ]
        },
        {
          "id": "zhipu-glm--v8",
          "label": "国际 · OpenAI Chat · 完整根",
          "region": "intl",
          "protocol": "openai_chat",
          "baseUrl": "https://api.z.ai/api/coding/paas/v4",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "glm-5.3",
          "sourceRefs": [
            "piProviderPresets.ts#L1470-L1487",
            "hermesProviderPresets.ts#L1843-L1862",
            "openclawProviderPresets.ts#L3168-L3200",
            "opencodeProviderPresets.ts#L2556-L2588"
          ]
        },
        {
          "id": "zhipu-glm--v9",
          "label": "Anthropic Messages",
          "protocol": "anthropic_messages",
          "baseUrl": "https://api.z.ai/api/anthropic",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "zcodeProviderPresets.ts#L45-L73"
          ]
        },
        {
          "id": "zhipu-glm--v10",
          "label": "Anthropic Messages",
          "protocol": "anthropic_messages",
          "baseUrl": "https://open.bigmodel.cn/api/anthropic",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "zcodeProviderPresets.ts#L74-L102"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "ai",
      "name": "千问AI平台",
      "aliases": [
        "Alibaba Cloud",
        "aliyun",
        "bailian",
        "DashScope",
        "qwen",
        "千问",
        "千问AI平台 Coding Plan",
        "千问AI平台 Token Plan",
        "百炼",
        "通义",
        "通义千问",
        "阿里",
        "阿里云",
        "阿里千问",
        "Qwen",
        "platform.qianwenai.com",
        "maas.qianwenaiapi.com",
        "bailian.console.aliyun.com",
        "coding.dashscope.aliyuncs.com",
        "token-plan.maas.qianwenaiapi.com"
      ],
      "tags": [
        "cn_official"
      ],
      "variants": [
        {
          "id": "ai--v1",
          "label": "payg · Anthropic Messages",
          "plan": "payg",
          "protocol": "anthropic_messages",
          "baseUrl": "https://maas.qianwenaiapi.com/apps/anthropic",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L1572-L1595"
          ]
        },
        {
          "id": "ai--v2",
          "label": "payg · Anthropic Bearer",
          "plan": "payg",
          "protocol": "anthropic_messages",
          "baseUrl": "https://maas.qianwenaiapi.com/apps/anthropic",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "defaultModel": "qwen3.8-max",
          "sourceRefs": [
            "claudeProviderPresets.ts#L1695-L1723"
          ]
        },
        {
          "id": "ai--v3",
          "label": "codingPlan · Anthropic Messages",
          "plan": "codingPlan",
          "protocol": "anthropic_messages",
          "baseUrl": "https://coding.dashscope.aliyuncs.com/apps/anthropic",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "qwen3.7-plus",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L1596-L1608",
            "hermesProviderPresets.ts#L2107-L2135"
          ]
        },
        {
          "id": "ai--v4",
          "label": "codingPlan · Anthropic Bearer",
          "plan": "codingPlan",
          "protocol": "anthropic_messages",
          "baseUrl": "https://coding.dashscope.aliyuncs.com/apps/anthropic",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "sourceRefs": [
            "claudeProviderPresets.ts#L1724-L1739"
          ]
        },
        {
          "id": "ai--v5",
          "label": "tokenPlan · Anthropic Messages",
          "plan": "tokenPlan",
          "protocol": "anthropic_messages",
          "baseUrl": "https://token-plan.maas.qianwenaiapi.com/apps/anthropic",
          "pathMode": "legacy",
          "credentialMode": "protocol-default",
          "defaultModel": "qwen3.8-max",
          "sourceRefs": [
            "claudeDesktopProviderPresets.ts#L1609-L1633",
            "hermesProviderPresets.ts#L2136-L2157",
            "openclawProviderPresets.ts#L3871-L3925"
          ]
        },
        {
          "id": "ai--v6",
          "label": "tokenPlan · Anthropic Bearer",
          "plan": "tokenPlan",
          "protocol": "anthropic_messages",
          "baseUrl": "https://token-plan.maas.qianwenaiapi.com/apps/anthropic",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "defaultModel": "qwen3.8-max",
          "sourceRefs": [
            "claudeProviderPresets.ts#L1740-L1769"
          ]
        },
        {
          "id": "ai--v7",
          "label": "payg · OpenAI Responses · 完整根",
          "plan": "payg",
          "protocol": "openai_responses",
          "baseUrl": "https://maas.qianwenaiapi.com/compatible-mode/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "qwen3.8-max",
          "sourceRefs": [
            "codexProviderPresets.ts#L2106-L2164"
          ]
        },
        {
          "id": "ai--v8",
          "label": "tokenPlan · OpenAI Responses · 完整根",
          "plan": "tokenPlan",
          "protocol": "openai_responses",
          "baseUrl": "https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "qwen3.8-max",
          "sourceRefs": [
            "codexProviderPresets.ts#L2165-L2207"
          ]
        },
        {
          "id": "ai--v9",
          "label": "payg · OpenAI Chat · 完整根",
          "plan": "payg",
          "protocol": "openai_chat",
          "baseUrl": "https://maas.qianwenaiapi.com/compatible-mode/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "qwen3.8-max",
          "sourceRefs": [
            "piProviderPresets.ts#L1488-L1513",
            "hermesProviderPresets.ts#L2086-L2106",
            "openclawProviderPresets.ts#L3831-L3870",
            "opencodeProviderPresets.ts#L2910-L2943"
          ]
        },
        {
          "id": "ai--v10",
          "label": "tokenPlan · OpenAI Chat · 完整根",
          "plan": "tokenPlan",
          "protocol": "openai_chat",
          "baseUrl": "https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "piProviderPresets.ts#L1514-L1542"
          ]
        },
        {
          "id": "ai--v11",
          "label": "tokenPlan · Anthropic Messages · 完整根",
          "plan": "tokenPlan",
          "protocol": "anthropic_messages",
          "baseUrl": "https://token-plan.maas.qianwenaiapi.com/apps/anthropic/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "opencodeProviderPresets.ts#L2944-L2980"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "p-ada03e01",
      "name": "模力方舟",
      "aliases": [
        "moark.com",
        "api.moark.com"
      ],
      "tags": [
        "aggregator"
      ],
      "variants": [
        {
          "id": "p-ada03e01--v1",
          "label": "Anthropic Bearer",
          "protocol": "anthropic_messages",
          "baseUrl": "https://moark.com/anthropic",
          "pathMode": "legacy",
          "credentialMode": "bearer",
          "defaultModel": "deepseek-v4.1-flash",
          "sourceRefs": [
            "claudeProviderPresets.ts#L3102-L3120"
          ]
        },
        {
          "id": "p-ada03e01--v2",
          "label": "OpenAI Responses · 完整根",
          "protocol": "openai_responses",
          "baseUrl": "https://moark.com/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "defaultModel": "deepseek-v4.1-flash",
          "sourceRefs": [
            "codexProviderPresets.ts#L4868-L4944"
          ]
        },
        {
          "id": "p-ada03e01--v3",
          "label": "OpenAI Chat · 完整根",
          "protocol": "openai_chat",
          "baseUrl": "https://api.moark.com/v1",
          "pathMode": "base-relative",
          "credentialMode": "protocol-default",
          "sourceRefs": [
            "piProviderPresets.ts#L3154-L3180",
            "openclawProviderPresets.ts#L6347-L6438",
            "opencodeProviderPresets.ts#L4329-L4380"
          ]
        }
      ],
      "restrictedEntries": []
    },
    {
      "id": "p-5e9a88f4",
      "name": "自定义网关",
      "aliases": [],
      "tags": [],
      "variants": [],
      "restrictedEntries": [
        {
          "id": "p-5e9a88f4--r1",
          "label": "自定义网关",
          "category": "adapter_required",
          "reason": "跨客户端同步模板；实际端点由用户提供，按客户端单独验证协议。",
          "sourceRefs": [
            "universalProviderPresets.ts#L77-L90"
          ]
        }
      ]
    }
  ]
};
