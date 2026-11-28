import type { CodexService } from './codex-service'
import type { PhoneStatus, Workspace } from './contracts'
import type { WorkRulesCommands } from './work-rules'
import { commandCapabilities, parseLocalCommand } from './command-spec.ts'
import { phoneTurn } from './phone-share.ts'
import { commandQuota } from './quota.ts'

export { localApprovalMode } from './command-spec.ts'

export interface PhoneCommands {
  start(thread: string, address: string): Promise<PhoneStatus>
  status(): PhoneStatus
  stop(): PhoneStatus
  decide(requestId: string, approve: boolean): boolean
}

type Service = Pick<CodexService, 'busy' | 'openThread' | 'send' | 'steer' | 'stop' | 'setTurnApprovalMode' |
  'setContinuous' | 'quota' | 'newThread' | 'continueThread'>

export async function localCommand(
  input: Record<string, unknown>, workspace: () => Workspace, service: Service,
  phone?: PhoneCommands, workRules?: WorkRulesCommands,
) {
  const command = parseLocalCommand(input)
  if (command.action === 'rulesGet' || command.action === 'rulesUpdate') {
    if (!workRules) throw new Error('工作守則服務未啟動。')
    return command.action === 'rulesGet' ? workRules.get() : workRules.update(command.revision, command.groups)
  }
  if (command.action === 'phoneStatus' || command.action === 'phoneStart' || command.action === 'phoneStop' || command.action === 'phoneDecide') {
    if (!phone) throw new Error('手機分享服務未啟動。')
    if (command.action === 'phoneDecide') return { accepted: phone.decide(command.requestId, command.approve) }
    if (command.action === 'phoneStatus') return phone.status()
    if (command.action === 'phoneStop') return phone.stop()
    return phone.start(command.thread, command.address)
  }
  if (command.action === 'help' || command.action === 'capabilities') return commandCapabilities
  if (command.action === 'health') return { version: workspace().version, busy: service.busy }
  if (command.action === 'list') {
    const { profiles, projects, threads, version } = workspace()
    return {
      version,
      profiles: profiles.map(({ id, name }) => ({ id, name })),
      projects: projects.map(({ id, name }) => ({ id, name })),
      threads: threads.map(({ id, title, projectId, profileId }) => ({
        id, title, profileId, projectId, project: projects.find(project => project.id === projectId)?.name ?? '',
      })),
    }
  }
  if (command.action === 'quota' || command.action === 'newThread' || command.action === 'continueThread') {
    const current = workspace()
    const { profileId } = command
    if (!current.profiles.some(profile => profile.id === profileId)) throw new Error('找不到帳號設定檔。')
    if (command.action === 'quota') {
      const windows = await service.quota(profileId).catch(() => null)
      return { profileId, ...commandQuota(windows) }
    }
    if (command.action === 'newThread') {
      if (!current.projects.some(project => project.id === command.projectId)) throw new Error('找不到專案。')
      const thread = await service.newThread(profileId, command.projectId)
      return { thread: thread.id, profileId, projectId: thread.projectId }
    }
    const { thread } = await service.continueThread(command.thread, profileId, command.message)
    return { thread: thread.id, sourceThread: command.thread, profileId, projectId: thread.projectId }
  }
  const id = command.thread
  if (command.action === 'status') {
    const activity = await service.openThread(id)
    return {
      thread: id, status: activity.status, error: activity.error, turnId: activity.turnId,
      steerTurnId: phoneTurn(activity), workId: activity.workId, approvalMode: activity.mode, continuous: Boolean(activity.continuous),
      messages: activity.messages.slice(-16).map(({ id, role, text }) => ({ id, role, text: text.slice(0, 8000) })),
    }
  }
  if (command.action === 'send') {
    await service.send(id, command.message, command.approvalMode, command.continuous)
    return { accepted: true, thread: id }
  }
  let changed: boolean | void
  if (command.action === 'stop' || command.action === 'setContinuous') {
    const target = command.turnId ? { turnId: command.turnId } : { workId: command.workId! }
    changed = command.action === 'stop' ? await service.stop(id, target)
      : await service.setContinuous(id, target, command.continuous)
  } else if (command.action === 'steer') {
    const activity = await service.openThread(id)
    if (activity.mode === 'full') throw new Error('本機指令無法接續完全存取權任務。')
    changed = await service.steer(id, command.turnId, command.message, command.requiredApprovalMode)
  } else {
    changed = await service.setTurnApprovalMode(id, command.turnId, command.approvalMode)
  }
  return changed === false ? { status: 'stale_turn' } : { accepted: true, thread: id }
}
