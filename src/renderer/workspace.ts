import { defineStore } from 'pinia'
import { isActive, type Account, type Activity, type Workspace } from '../desktop/contracts'

export const useWorkspace = defineStore('workspace', {
  state: () => ({
    workspace: { version: '', profiles: [], projects: [], threads: [], executable: '' } as Workspace,
    account: null as Account | null,
    profile: '',
    project: '',
    thread: '',
    activities: {} as Record<string, Activity>,
  }),
  getters: {
    conversations: (state) => state.workspace.threads.filter((thread) =>
      thread.profileId === state.profile && (!state.project || state.project === thread.projectId)),
    active: (state) => state.activities[state.thread],
    busy: (state) => Object.values(state.activities).some(({ status }) => isActive(status)),
  },
  actions: {
    setWorkspace(value: Workspace) {
      this.workspace = value
      if (!value.profiles.some((item) => item.id === this.profile)) this.profile = value.profiles[0]?.id || ''
      if (!value.projects.some((item) => item.id === this.project)) this.project = value.projects[0]?.id || ''
    },
  },
})
