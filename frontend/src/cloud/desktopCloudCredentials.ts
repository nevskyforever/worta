import { invoke } from '@tauri-apps/api/core'

export interface DesktopCloudKey {
  readonly context_id: string
  readonly master_key: string
}

export interface DesktopCloudCredential {
  readonly account: string
  readonly username: string
  readonly refresh_token: string
  readonly provisioned: boolean
  readonly key?: DesktopCloudKey | null
}

export interface DesktopCloudCredentials {
  read(): Promise<DesktopCloudCredential | null>
  write(session: DesktopCloudCredential): Promise<void>
  clear(): Promise<void>
}

export const desktopCloudCredentials: DesktopCloudCredentials = {
  read: () => invoke('read_cloud_credential'),
  write: session => invoke('write_cloud_credential', { session }),
  clear: () => invoke('clear_cloud_credential'),
}
