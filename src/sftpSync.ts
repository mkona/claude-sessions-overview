import * as fsp from 'fs/promises';
import * as path from 'path';
import * as vscode from 'vscode';

const SFTP_EXTENSION_IDS = ['kreare.kreare-sftp', 'Natizyskunk.sftp', 'liximomo.sftp'];
const CONFIG_PATH = path.join('.vscode', 'sftp.json');
const CHOSEN_KEY = 'claudeSessions.sftpProfiles';
export const PICK_PROFILE_COMMAND = 'claudeSessions.sftpSetProfile';

interface SftpConfig {
  profiles?: Record<string, unknown>;
  defaultProfile?: string;
}

interface ProjectProfiles {
  folder: string;
  names: string[];
  defaultProfile?: string;
}

/**
 * The SFTP extension keeps one active profile for the whole window, sets it to the defaultProfile of
 * whichever sftp.json it loaded last, and lists every loaded project's profiles in its own picker. So with
 * several projects open it uploads and compares against another project's profile. It also never loads
 * configs of folders added after it started. This keeps the profile on the project in front of the user, with
 * a status bar picker that only offers that project's profiles and remembers the choice per project.
 */
export class SftpSync implements vscode.Disposable {
  private activeFolder?: string;
  private current?: ProjectProfiles;
  private profile: string | null = null;
  private readonly item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 49);

  constructor(
    private readonly log: vscode.OutputChannel,
    private readonly state: vscode.Memento,
  ) {
    this.item.command = PICK_PROFILE_COMMAND;
  }

  private get extension(): vscode.Extension<unknown> | undefined {
    for (const id of SFTP_EXTENSION_IDS) {
      const ext = vscode.extensions.getExtension(id);
      if (ext) return ext;
    }
    return undefined;
  }

  /** SFTP reloads a config when its file changes, so touching it makes a newly added folder usable. */
  async folderAdded(folder: string): Promise<void> {
    if (!this.extension) return;
    const file = path.join(folder, CONFIG_PATH);
    try {
      const now = new Date();
      await fsp.utimes(file, now, now);
      this.log.appendLine(`SFTP: loading ${file}`);
    } catch {
      /* no sftp.json in this project */
    }
  }

  async activeProjectChanged(cwd: string | undefined): Promise<void> {
    if (!cwd || !this.extension) return;
    const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(cwd))?.uri.fsPath ?? cwd;
    if (folder === this.activeFolder) return;
    this.activeFolder = folder;
    const project = await readProject(folder);
    if (this.activeFolder !== folder) return;
    this.current = project;
    if (!project) {
      this.item.hide();
      return;
    }
    const chosen = this.chosen()[folder];
    const profile = chosen !== undefined && (chosen === null || project.names.includes(chosen)) ? chosen : (project.defaultProfile ?? null);
    await this.apply(project, profile);
  }

  async pickProfile(): Promise<void> {
    const editor = vscode.window.activeTextEditor?.document.uri;
    if (editor?.scheme === 'file') await this.activeProjectChanged(editor.fsPath);
    const project = this.current;
    if (!project) {
      void vscode.window.showInformationMessage('The current project has no SFTP profiles.');
      return;
    }
    const items = [
      ...project.names.map((name) => ({
        label: name,
        description: [name === this.profile ? 'active' : '', name === project.defaultProfile ? 'default' : ''].filter(Boolean).join(' · '),
        value: name as string | null,
      })),
      { label: 'UNSET', description: this.profile === null ? 'active' : '', value: null },
    ];
    const picked = await vscode.window.showQuickPick(items, {
      title: `SFTP profile for ${path.basename(project.folder)}`,
      placeHolder: 'Profile used for uploads, downloads and compare in this project',
    });
    if (!picked) return;
    await this.state.update(CHOSEN_KEY, { ...this.chosen(), [project.folder]: picked.value });
    await this.apply(project, picked.value);
  }

  dispose(): void {
    this.item.dispose();
  }

  private chosen(): Record<string, string | null> {
    return this.state.get<Record<string, string | null>>(CHOSEN_KEY, {});
  }

  private async apply(project: ProjectProfiles, profile: string | null): Promise<void> {
    const ext = this.extension;
    if (!ext) return;
    try {
      if (!ext.isActive) await ext.activate();
      if (this.activeFolder !== project.folder) return;
      await vscode.commands.executeCommand('sftp.setProfile', profile);
      this.profile = profile;
      this.item.text = `$(cloud-upload) ${path.basename(project.folder)}: ${profile ?? 'no profile'}`;
      this.item.tooltip = `SFTP profile for ${project.folder}. Click to change it for this project.`;
      this.item.show();
      this.log.appendLine(`SFTP: profile ${profile ?? '(none)'} for ${project.folder}`);
    } catch (err) {
      this.log.appendLine(`SFTP: could not set profile for ${project.folder}: ${String(err)}`);
    }
  }
}

async function readProject(folder: string): Promise<ProjectProfiles | undefined> {
  let configs: SftpConfig[];
  try {
    const parsed = JSON.parse(await fsp.readFile(path.join(folder, CONFIG_PATH), 'utf8')) as SftpConfig | SftpConfig[];
    configs = (Array.isArray(parsed) ? parsed : [parsed]).filter((c) => c && typeof c === 'object');
  } catch {
    return undefined;
  }
  const names = [...new Set(configs.flatMap((c) => (c.profiles && typeof c.profiles === 'object' ? Object.keys(c.profiles) : [])))];
  if (!names.length) return undefined;
  const defaultProfile = configs.find((c) => typeof c.defaultProfile === 'string' && c.defaultProfile)?.defaultProfile;
  return { folder, names, defaultProfile };
}
