import { contextBridge, ipcRenderer } from 'electron'
import type { ActivityEvent, DesktopApi, PhoneShareState } from './contracts'

const api: DesktopApi = {
  rulesGet: () => ipcRenderer.invoke('tomcode:rulesGet'),
  rulesUpdate: (revision, groups) => ipcRenderer.invoke('tomcode:rulesUpdate', revision, groups),
  phoneStatus: () => ipcRenderer.invoke('tomcode:phoneStatus'),
  phoneStart: (thread, address) => ipcRenderer.invoke('tomcode:phoneStart', thread, address),
  phoneStop: () => ipcRenderer.invoke('tomcode:phoneStop'),
  phoneDecide: (request, approve) => ipcRenderer.invoke('tomcode:phoneDecide', request, approve),
  setTurnApprovalMode: (thread, turn, mode) => ipcRenderer.invoke('tomcode:setTurnApprovalMode', thread, turn, mode),
  subscribePhone(callback) {
    const listener = (_event: unknown, state: PhoneShareState) => callback(state)
    ipcRenderer.on('tomcode:phoneState', listener)
    return () => ipcRenderer.removeListener('tomcode:phoneState', listener)
  },
  workspace: () => ipcRenderer.invoke('tomcode:workspace'),
  copyText: (message) => ipcRenderer.invoke('tomcode:copyText', message),
  readSession: () => ipcRenderer.invoke('tomcode:readSession'),
  saveSession: (session) => ipcRenderer.invoke('tomcode:saveSession', session),
  account: (profile) => ipcRenderer.invoke('tomcode:account', profile),
  quota: (profile) => ipcRenderer.invoke('tomcode:quota', profile),
  setApprovalMode: (profile, mode) => ipcRenderer.invoke('tomcode:setApprovalMode', profile, mode),
  models: (profile) => ipcRenderer.invoke('tomcode:models', profile),
  login: (profile) => ipcRenderer.invoke('tomcode:login', profile),
  cancelLogin: (profile) => ipcRenderer.invoke('tomcode:cancelLogin', profile),
  newProfile: (profile) => ipcRenderer.invoke('tomcode:newProfile', profile),
  renameProfile: (profile, name) => ipcRenderer.invoke('tomcode:renameProfile', profile, name),
  chooseExecutable: () => ipcRenderer.invoke('tomcode:chooseExecutable'),
  chooseProject: () => ipcRenderer.invoke('tomcode:chooseProject'),
  gitWorkspace: (project) => ipcRenderer.invoke('tomcode:gitWorkspace', project),
  createWorktree: (project, name, base) => ipcRenderer.invoke('tomcode:createWorktree', project, name, base),
  newThread: (profile, project) => ipcRenderer.invoke('tomcode:newThread', profile, project),
  openThread: (thread) => ipcRenderer.invoke('tomcode:openThread', thread),
  continueThread: (thread, profile) => ipcRenderer.invoke('tomcode:continueThread', thread, profile),
  send: (thread, prompt, mode, continuous, settings) => ipcRenderer.invoke('tomcode:send', thread, prompt, mode, continuous, settings),
  steer: (thread, turn, prompt) => ipcRenderer.invoke('tomcode:steer', thread, turn, prompt),
  stop: (thread) => ipcRenderer.invoke('tomcode:stop', thread),
  review: (thread, approval, accept) => ipcRenderer.invoke('tomcode:review', thread, approval, accept),
  subscribe(callback) {
    const listener = (_event: unknown, event: ActivityEvent) => callback(event)
    ipcRenderer.on('tomcode:activity', listener)
    return () => ipcRenderer.removeListener('tomcode:activity', listener)
  },
}
contextBridge.exposeInMainWorld('tomcode', api)
