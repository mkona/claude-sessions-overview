import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { resolveClaudeExecutable } from './agent/claudePath';
import type { ActiveChat, OpenIntent } from './chat/chatPanel';
import { expectedTranscriptPath } from './chat/transcriptTail';
import { parentPids } from './focus';
import { stopProcess } from './store';
import { entrypointLabel, SessionInfo } from './types';

export interface TerminalSessionsDeps {
  extensionUri: vscode.Uri;
  log: vscode.OutputChannel;
  claudeDir: () => string;
  claudeCommand: () => string;
  /** Resolves false when the extension host restarts to add the folder; the open is redone afterwards. */
  ensureProjectFolder: (cwd: string, intent: OpenIntent) => Promise<boolean>;
  /** Window-scoped store for the tabs to reopen after a reload. */
  state: vscode.Memento;
}

const OPEN_KEY = 'claudeSessions.openTerminals';

interface Launched {
  sessionId: string;
  cwd: string;
  title: string;
}

/**
 * Sessions run as the real `claude` CLI in editor-area terminals. A terminal is matched to its session through
 * the claude pid in ~/.claude/sessions, so sessions whose id changes after /clear are still recognized.
 * VS Code would revive these tabs after a reload as a plain shell, so they are transient and reopened here
 * with `claude --resume` instead.
 */
export class TerminalSessions implements vscode.Disposable {
  private sessions: SessionInfo[] = [];
  private readonly launched = new Map<vscode.Terminal, Launched>();
  private readonly terminalPids = new WeakMap<vscode.Terminal, number | undefined>();
  private readonly ancestors = new Map<number, number[]>();
  private bySession = new Map<string, vscode.Terminal>();
  private current?: ActiveChat;
  private readonly disposables: vscode.Disposable[] = [];
  private readonly activeEmitter = new vscode.EventEmitter<ActiveChat | undefined>();
  private readonly ownedEmitter = new vscode.EventEmitter<void>();

  readonly onDidChangeActive = this.activeEmitter.event;
  readonly onDidChangeOwned = this.ownedEmitter.event;

  constructor(private readonly deps: TerminalSessionsDeps) {
    this.disposables.push(
      vscode.window.onDidChangeActiveTerminal((t) => this.noteActive(t)),
      vscode.window.onDidCloseTerminal((t) => {
        if (t.exitStatus?.reason === vscode.TerminalExitReason.Shutdown) return;
        if (this.launched.has(t)) this.deps.log.appendLine(`Claude terminal closed: ${t.name} (exit ${t.exitStatus?.code ?? '?'})`);
        const was = this.launched.delete(t);
        for (const [id, terminal] of this.bySession) if (terminal === t) this.bySession.delete(id);
        if (was) this.save();
        this.ownedEmitter.fire();
      }),
      this.activeEmitter,
      this.ownedEmitter,
    );
  }

  active(): ActiveChat | undefined {
    return this.current;
  }

  ownedSessionIds(): Set<string> {
    const ids = new Set(this.bySession.keys());
    for (const l of this.launched.values()) ids.add(l.sessionId);
    return ids;
  }

  async updateSessions(sessions: SessionInfo[]): Promise<void> {
    this.sessions = sessions;
    const next = new Map<string, vscode.Terminal>();
    const terminals = await Promise.all(vscode.window.terminals.map(async (t) => ({ t, pid: await this.pidOf(t) })));
    for (const s of sessions) {
      if (!s.live || !s.pid) continue;
      const chain = await this.ancestry(s.pid);
      const match = terminals.find((x) => x.pid !== undefined && chain.includes(x.pid));
      if (match) next.set(s.sessionId, match.t);
    }
    for (const [t, l] of this.launched) {
      const adopted = [...next.entries()].find(([, terminal]) => terminal === t)?.[0];
      if (adopted && adopted !== l.sessionId) {
        l.sessionId = adopted;
        this.save();
      }
    }
    const changed = next.size !== this.bySession.size || [...next].some(([id, t]) => this.bySession.get(id) !== t);
    this.bySession = next;
    if (changed) this.ownedEmitter.fire();
    this.noteActive(vscode.window.activeTerminal);
  }

  /** Reopens the CLI tabs this window had before it reloaded. */
  async restore(): Promise<void> {
    const saved = this.deps.state.get<Launched[]>(OPEN_KEY, []).filter((l) => l && typeof l.sessionId === 'string' && typeof l.cwd === 'string');
    for (const [index, l] of saved.entries()) {
      const running = this.terminalFor(l.sessionId) ?? vscode.window.terminals.find((t) => argsOf(t).includes(l.sessionId));
      if (running) {
        if (!this.launched.has(running)) this.launched.set(running, { ...l });
        continue;
      }
      const session = this.sessions.find((s) => s.sessionId === l.sessionId);
      if (session?.live) continue;
      const started = !!session || fs.existsSync(expectedTranscriptPath(this.deps.claudeDir(), l.cwd, l.sessionId));
      const args = started ? ['--resume', l.sessionId] : ['--session-id', l.sessionId];
      await this.launch({ ...l, title: session?.title ?? l.title }, args, index < saved.length - 1);
    }
    this.save();
  }

  async open(session: SessionInfo): Promise<void> {
    const existing = this.terminalFor(session.sessionId);
    if (existing) {
      existing.show();
      this.noteActive(existing);
      return;
    }
    if (session.live && session.pid) {
      const label = entrypointLabel(session.entrypoint);
      const choice = await vscode.window.showWarningMessage(
        `“${session.title}” is running elsewhere (${label}, pid ${session.pid}).`,
        {
          modal: true,
          detail: 'Take over stops that claude process and resumes the session here. Its window or terminal stays open.',
        },
        'Take Over',
      );
      if (choice !== 'Take Over') return;
      if (!(await stopProcess(session.pid))) {
        void vscode.window.showErrorMessage(`Could not stop the Claude process (pid ${session.pid}).`);
        return;
      }
      this.deps.log.appendLine(`Took over ${session.sessionId} from pid ${session.pid}.`);
    }
    if (!(await this.deps.ensureProjectFolder(session.cwd, { sessionId: session.sessionId, cwd: session.cwd }))) return;
    await this.launch({ sessionId: session.sessionId, cwd: session.cwd, title: session.title }, ['--resume', session.sessionId]);
  }

  async openById(sessionId: string, cwd: string, title?: string): Promise<void> {
    const known = this.sessions.find((s) => s.sessionId === sessionId);
    if (known) return this.open(known);
    if (this.terminalFor(sessionId)) return this.terminalFor(sessionId)!.show();
    if (!(await this.deps.ensureProjectFolder(cwd, { sessionId, cwd }))) return;
    await this.launch({ sessionId, cwd, title: title || path.basename(cwd) || cwd }, ['--resume', sessionId]);
  }

  async newSession(cwd: string): Promise<void> {
    if (!(await this.deps.ensureProjectFolder(cwd, { cwd }))) return;
    const sessionId = randomUUID();
    await this.launch({ sessionId, cwd, title: `New session · ${path.basename(cwd) || cwd}` }, ['--session-id', sessionId]);
  }

  dispose(): void {
    for (const d of this.disposables) d.dispose();
  }

  private terminalFor(sessionId: string): vscode.Terminal | undefined {
    const mapped = this.bySession.get(sessionId);
    if (mapped && vscode.window.terminals.includes(mapped)) return mapped;
    for (const [t, l] of this.launched) if (l.sessionId === sessionId) return t;
    return undefined;
  }

  private save(): void {
    void this.deps.state.update(OPEN_KEY, [...this.launched.values()]);
  }

  private async launch(info: Launched, args: string[], preserveFocus = false): Promise<void> {
    const command = this.deps.claudeCommand();
    const claude = await resolveClaudeExecutable(command);
    if (!claude) {
      void vscode.window.showErrorMessage(`Claude CLI not found (tried “${command}”). Set claudeSessions.claudeCommand to the full path.`);
      return;
    }
    const terminal = vscode.window.createTerminal({
      name: info.title.length > 40 ? info.title.slice(0, 39) + '…' : info.title,
      cwd: info.cwd,
      shellPath: claude,
      shellArgs: args,
      env: { CLAUDECODE: null, CLAUDE_CODE_ENTRYPOINT: null },
      iconPath: vscode.Uri.joinPath(this.deps.extensionUri, 'media', 'claude.svg'),
      location: { viewColumn: vscode.ViewColumn.One, preserveFocus },
      isTransient: true,
    });
    this.launched.set(terminal, { ...info });
    this.save();
    this.deps.log.appendLine(`Claude terminal: ${args.join(' ')} in ${info.cwd}`);
    terminal.show(preserveFocus);
    this.ownedEmitter.fire();
    if (!preserveFocus) this.noteActive(terminal);
  }

  private noteActive(terminal: vscode.Terminal | undefined): void {
    if (!terminal) return;
    const chat = this.chatFor(terminal);
    if (!chat) return;
    const same = this.current && this.current.sessionId === chat.sessionId && this.current.cwd === chat.cwd;
    this.current = chat;
    if (!same) this.activeEmitter.fire(chat);
  }

  private chatFor(terminal: vscode.Terminal): ActiveChat | undefined {
    let sessionId: string | undefined;
    for (const [id, t] of this.bySession) if (t === terminal) sessionId = id;
    const launched = this.launched.get(terminal);
    sessionId ??= launched?.sessionId;
    if (!sessionId) return undefined;
    const session = this.sessions.find((s) => s.sessionId === sessionId);
    const cwd = session?.cwd ?? launched?.cwd;
    if (!cwd) return undefined;
    return {
      sessionId,
      cwd,
      title: session?.title ?? launched?.title ?? sessionId,
      transcriptPath: session?.transcriptPath ?? expectedTranscriptPath(this.deps.claudeDir(), cwd, sessionId),
    };
  }

  private async pidOf(terminal: vscode.Terminal): Promise<number | undefined> {
    if (this.terminalPids.has(terminal)) return this.terminalPids.get(terminal);
    const pid = await terminal.processId;
    this.terminalPids.set(terminal, pid);
    return pid;
  }

  private async ancestry(pid: number): Promise<number[]> {
    let chain = this.ancestors.get(pid);
    if (!chain) {
      chain = [pid, ...(await parentPids(pid, 4))];
      this.ancestors.set(pid, chain);
      if (this.ancestors.size > 200) this.ancestors.delete(this.ancestors.keys().next().value as number);
    }
    return chain;
  }
}

function argsOf(terminal: vscode.Terminal): string[] {
  const options = terminal.creationOptions as vscode.TerminalOptions;
  const args = options?.shellArgs;
  return Array.isArray(args) ? args : typeof args === 'string' ? [args] : [];
}
