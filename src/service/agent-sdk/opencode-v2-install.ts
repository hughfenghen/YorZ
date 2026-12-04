import { resolveGlobalPackageInstall } from '../system-notifications.js'

/**
 * opencode v2 的「按需安装」信息。
 *
 * 单独成模块是为了避开循环依赖：适配器要引用安装命令，
 * 而运行时管理器要引用适配器里的候选链解析。
 */

/** opencode v2 的 npm 包名。 */
export const OPENCODE_V2_PACKAGE = '@opencode/cli'
/**
 * opencode v2 的版本区间。
 *
 * `~2.4.2`：同一小版本内自动跟随补丁修复，**不跨小版本漂移**——
 * 跨小版本会触发平台二进制整包重下（一次 263 MB）。
 */
export const OPENCODE_V2_VERSION_RANGE = '~2.4.2'

/**
 * 按需安装 opencode v2 时用的命令。
 *
 * 包管理器判定与 YorZ 自更新走同一套逻辑：用户把命令整行复制到终端，
 * 装到的就是 YorZ 自己会用到的那个包管理器环境。
 */
export function opencodeV2InstallCommand(
  env: NodeJS.ProcessEnv = process.env,
  argv: string[] = process.argv,
): string {
  const spec = `${OPENCODE_V2_PACKAGE}@${OPENCODE_V2_VERSION_RANGE}`
  const install = resolveGlobalPackageInstall(
    env as Parameters<typeof resolveGlobalPackageInstall>[0],
    argv,
    spec,
  )
  return [install.cmd, ...install.args].join(' ')
}
