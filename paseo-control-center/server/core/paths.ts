import os from "node:os"; // 仅在实例化解析时按需回退 os.homedir()，严禁顶层静态捕获
import path from "node:path"; // 引入跨平台路径拼接工具

// 改动原因：实现可注入 PathResolver；业务背景：确保测试沙箱与隔离 HOME/XDG/PASEO_HOME 完全生效，严禁模块顶层缓存 os.homedir()（03 §5.1/§8.1）；影响范围：server/core、M1–M4、tests/core/helpers

export interface PathResolverOptions { // 可注入路径覆盖选项（用于测试沙箱与隔离宿主）
  homeDir?: string; // 覆盖用户主目录 HOME
  paseoHome?: string; // 覆盖 Paseo 数据根目录 PASEO_HOME
  xdgConfigHome?: string; // 覆盖 XDG_CONFIG_HOME
  env?: NodeJS.ProcessEnv; // 覆盖读取环境变量的来源对象
}

export class PathResolver { // 统一管理 Control Center 与 6 受管目标全部本地路径
  private readonly options: PathResolverOptions; // 保存构造期注入配置（惰性解析）

  constructor(options: PathResolverOptions = {}) { // 允许零参默认构造或测试显式注入
    this.options = options; // 记录注入覆盖项
  }

  getEnv(): NodeJS.ProcessEnv { // 返回当前生效的环境变量源
    return this.options.env ?? process.env; // 默认实时读取 process.env，避免启动时写死
  }

  homeDir(): string { // 实时解析用户主目录（支持沙箱 HOME 重定向）
    if (this.options.homeDir) return path.resolve(this.options.homeDir); // 优先显式注入 homeDir
    const envHome = this.getEnv().HOME?.trim(); // 读取当前环境 HOME
    return path.resolve(envHome && envHome.length > 0 ? envHome : os.homedir()); // 缺失时才调用 os.homedir()
  }

  paseoHome(): string { // 解析 Paseo 根目录（默认 ~/.paseo，优先 PASEO_HOME）
    if (this.options.paseoHome) return path.resolve(this.options.paseoHome); // 优先显式注入 paseoHome
    const envPaseo = this.getEnv().PASEO_HOME?.trim(); // 读取环境 PASEO_HOME
    return path.resolve(envPaseo && envPaseo.length > 0 ? envPaseo : path.join(this.homeDir(), ".paseo")); // 回退至 <HOME>/.paseo
  }

  xdgConfigHome(): string { // 解析 XDG_CONFIG_HOME（默认 ~/.config）
    if (this.options.xdgConfigHome) return path.resolve(this.options.xdgConfigHome); // 优先显式注入
    const envXdg = this.getEnv().XDG_CONFIG_HOME?.trim(); // 读取环境 XDG_CONFIG_HOME
    return path.resolve(envXdg && envXdg.length > 0 ? envXdg : path.join(this.homeDir(), ".config")); // 回退至 <HOME>/.config
  }

  // ==================== Control Center 自有存储路径（~/.paseo/control-center/） ====================

  controlCenterDir(): string { // 插件自有数据根目录（0700）
    return path.join(this.paseoHome(), "control-center"); // 对应 03 §5.1
  }

  configPath(): string { // 主业务配置路径 config.json（不含明文凭据）
    return path.join(this.controlCenterDir(), "config.json");
  }

  secretsPath(): string { // 隔离凭据库路径 secrets.json（强制 0600）
    return path.join(this.controlCenterDir(), "secrets.json");
  }

  txJournalPath(): string { // 事务日志路径 tx-journal.json（全局锁原子写）
    return path.join(this.controlCenterDir(), "tx-journal.json");
  }

  mcpCachePath(): string { // MCP 工具元数据缓存路径 mcp-cache.json
    return path.join(this.controlCenterDir(), "mcp-cache.json");
  }

  paseoGatewayStatePath(): string { // Paseo 宿主接管网关状态路径（存于插件自有目录，避免污染 ~/.paseo/config.json strict schema）
    return path.join(this.controlCenterDir(), "paseo-gateway-state.json");
  }

  snapshotsDir(): string { // Takeover Snapshot 根目录 snapshots/（0700）
    return path.join(this.controlCenterDir(), "snapshots");
  }

  snapshotDir(snapshotId: string): string { // 单份快照目录路径 snapshots/<snapshotId>
    return path.join(this.snapshotsDir(), snapshotId);
  }

  // ==================== 6 受管目标原生配置文件路径（02 §1.2 & 03 §2.5） ====================

  agyMcpConfigPath(): string { // Antigravity MCP 配置路径
    return path.join(this.homeDir(), ".gemini", "config", "mcp_config.json");
  }

  agyHooksConfigPath(): string { // Antigravity Hooks 配置路径
    return path.join(this.homeDir(), ".gemini", "config", "hooks.json");
  }

  agySkillsDir(): string { // Antigravity 主软链技能目录（DEC-008）
    return path.join(this.homeDir(), ".gemini", "skills");
  }

  codexConfigPath(): string { // Codex TOML 主配置路径
    return path.join(this.homeDir(), ".codex", "config.toml");
  }

  codexHooksConfigPath(): string { // Codex Hooks 配置路径
    return path.join(this.homeDir(), ".codex", "hooks.json");
  }

  codexSkillsDir(): string { // Codex 技能软链目录
    return path.join(this.homeDir(), ".codex", "skills");
  }

  claudeSettingsPath(): string { // Claude Code LLM 设置文件路径
    return path.join(this.homeDir(), ".claude", "settings.json");
  }

  claudeJsonPath(): string { // Claude Code MCP 配置文件路径
    return path.join(this.homeDir(), ".claude.json");
  }

  claudeSkillsDir(): string { // Claude Code 技能软链目录
    return path.join(this.homeDir(), ".claude", "skills");
  }

  piModelsPath(): string { // Pi 模型提供方配置文件路径
    return path.join(this.homeDir(), ".pi", "agent", "models.json");
  }

  piSettingsPath(): string { // Pi 活跃与回退模型配置文件路径
    return path.join(this.homeDir(), ".pi", "agent", "settings.json");
  }

  piMcpPath(): string { // Pi MCP 配置文件路径
    return path.join(this.homeDir(), ".pi", "agent", "mcp.json");
  }

  piExtensionsDir(): string { // Pi 扩展（含 herdr-agent-state.ts）目录
    return path.join(this.homeDir(), ".pi", "agent", "extensions");
  }

  piSkillsDir(): string { // Pi 技能软链目录
    return path.join(this.homeDir(), ".pi", "agent", "skills");
  }

  opencodeConfigPath(): string { // OpenCode 主配置文件路径
    return path.join(this.xdgConfigHome(), "opencode", "opencode.json");
  }

  opencodeCliConfigPath(): string { // OpenCode CLI/Plugins 配置文件路径（含 herdr 特征）
    return path.join(this.xdgConfigHome(), "opencode", "cli.json");
  }

  opencodeSkillsDir(): string { // OpenCode 技能软链目录
    return path.join(this.xdgConfigHome(), "opencode", "skills");
  }

  paseoConfigPath(): string { // Paseo 宿主主配置文件路径
    return path.join(this.paseoHome(), "config.json");
  }

  magpieDir(): string { // 外部并存 Magpie 配置目录（严格只读）
    return path.join(this.xdgConfigHome(), "magpie");
  }

  ccSwitchDbPath(): string { // 外部并存 CC Switch SQLite 主库路径（严格只读，QI-02 新增）
    return path.join(this.homeDir(), ".cc-switch", "cc-switch.db"); // 基于可注入 homeDir 解析 ~/.cc-switch/cc-switch.db
  }

  skillsAuthorityDir(): string { // Skills 权威源目录 ~/.agents/skills/
    return path.join(this.homeDir(), ".agents", "skills");
  }
}
