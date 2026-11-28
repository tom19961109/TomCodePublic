import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs'
import { delimiter, isAbsolute, join } from 'node:path'

export const verifiedVersion = '0.172.0'

function systemTool(name: string, args: string[]) {
  const result = spawnSync(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', name), args, { encoding: 'utf8' })
  if (result.status !== 0) throw new Error(name + ' failed to protect the TomCode profile.')
  return result.stdout
}

export function profileHome(profile: string) {
  const base = process.env.LOCALAPPDATA
  if (process.platform !== 'win32' || !base || !isAbsolute(base)) {
    throw new Error('The TomCode M0 profile requires Windows and LOCALAPPDATA.')
  }
  if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(profile) ||
      /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/.test(profile)) {
    throw new Error('Use a lowercase profile slug such as demo-a or demo-b.')
  }
  const parent = join(base, 'TomCode', 'profiles')
  mkdirSync(parent, { recursive: true })
  const root = join(realpathSync(parent), profile)
  mkdirSync(root, { recursive: true })
  if (realpathSync(root).toLowerCase() !== root.toLowerCase()) {
    throw new Error('A profile must be a dedicated directory.')
  }
  const sid = systemTool('whoami.exe', ['/user', '/fo', 'csv', '/nh']).match(/S-1-(?:\d+-)+\d+/)?.[0]
  if (!sid) throw new Error('Unable to identify the Windows account.')
  systemTool('icacls.exe', [root, '/grant:r', '*' + sid + ':(OI)(CI)F', '/inheritance:r'])
  const home = join(root, 'codex')
  mkdirSync(home, { recursive: true })
  if (realpathSync(home).toLowerCase() !== home.toLowerCase()) {
    throw new Error('A Codex home must be inside its TomCode profile.')
  }
  try {
    writeFileSync(join(home, 'config.toml'), 'cli_auth_credentials_store = "file"\n', { flag: 'wx' })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
  return home
}

export function childEnvironment(home: string): NodeJS.ProcessEnv {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(OPENAI_|AZURE_OPENAI_|CHATGPT_|CODEX_)/i.test(key),
  ))
  return { ...env, CODEX_HOME: home }
}

export function detectCodexExecutable() {
  const configured = process.env.TOMCODE_CODEX_EXE
  if (configured && existsSync(configured)) return configured
  const roots = [...(process.env.PATH ?? '').split(delimiter)]
  if (process.env.APPDATA) roots.push(join(process.env.APPDATA, 'npm'))
  const vendor = ['node_modules', '@openai', 'codex', 'node_modules', '@openai', 'codex-win32-x64',
    'vendor', 'x86_64-pc-windows-msvc', 'bin', 'codex.exe']
  return roots.filter(isAbsolute).map((root) => join(root, ...vendor)).find(existsSync) ?? ''
}

export function codexExecutable(env: NodeJS.ProcessEnv, configured = '') {
  const path = configured || detectCodexExecutable()
  if (!path || !isAbsolute(path) || !/\.exe$/i.test(path)) {
    throw new Error('請選擇官方 codex.exe，或設定 TOMCODE_CODEX_EXE。')
  }
  const result = spawnSync(path, ['--version'], { env, encoding: 'utf8', timeout: 10000, windowsHide: true })
  if (result.status !== 0 || result.stdout.trim() !== 'codex-cli ' + verifiedVersion) {
    throw new Error('此版本需要官方 Codex CLI ' + verifiedVersion + '。')
  }
  return path
}
