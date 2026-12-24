export interface BackupCreds {
  hfToken: string | null;
  hfRepo: string | null;
}

let _cached: BackupCreds | null = null;

export function bustBackupCredsCache(): void {
  _cached = null;
}

export async function getBackupCreds(): Promise<BackupCreds> {
  if (_cached) return _cached;
  const creds: BackupCreds = {
    hfToken: process.env.WORKSPACE_BACKUP_HF_TOKEN?.trim() || null,
    hfRepo: process.env.WORKSPACE_BACKUP_HF_REPO?.trim() || null,
  };
  _cached = creds;
  return creds;
}
