import { useEffect, useRef, useState } from 'react';
import { create } from 'zustand';
import type { McpStatus } from '@shared/types';
import { Icon } from './icons';

const useMcp = create<{ status?: McpStatus; open: boolean; failure?: string }>(() => ({
  open: false,
}));

function configure(change: { enabled?: boolean; allowWrites?: boolean }): void {
  window.cardspy.configureMcp(change).then(
    (status) => useMcp.setState({ status, failure: undefined }),
    (e: unknown) => useMcp.setState({ failure: e instanceof Error ? e.message : String(e) }),
  );
}

/** How Claude Code is told about the server. Other clients need the same URL and header. */
function addCommand(status: McpStatus): string {
  return `claude mcp add --transport http card-spy ${status.url} --header "Authorization: Bearer ${status.token}"`;
}

/** In the status bar: says whether an agent can reach the readers, and opens the settings. */
export function McpButton() {
  const status = useMcp((s) => s.status);
  useEffect(() => {
    // Listen before asking, so a change while the answer is on its way isn't lost.
    const stop = window.cardspy.onMcpChanged((next) => useMcp.setState({ status: next }));
    void window.cardspy.getMcpStatus().then((first) => {
      if (!useMcp.getState().status) useMcp.setState({ status: first });
    });
    return stop;
  }, []);
  if (!status) return null;

  const state = !status.enabled ? 'off' : status.running ? 'on' : 'error';
  const title = {
    off: 'AI agents cannot use the readers',
    on: `AI agents can use the readers at ${status.url}`,
    error: status.error ?? 'The MCP server is not running',
  }[state];
  return (
    <button
      className={`statusbar-link mcp-${state}`}
      title={title}
      onClick={() => useMcp.setState({ open: true })}
    >
      <span className="mcp-dot" /> MCP {state === 'error' ? 'failed' : state}
    </button>
  );
}

export function McpDialogHost() {
  const { status, open, failure } = useMcp();
  const [copied, setCopied] = useState(false);
  const dialog = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (open) dialog.current?.focus();
  }, [open]);
  if (!open || !status) return null;

  const close = () => useMcp.setState({ open: false, failure: undefined });
  const command = addCommand(status);
  const problem = failure ?? status.error;

  return (
    <div className="dialog-backdrop" onMouseDown={close}>
      <div
        ref={dialog}
        className="dialog mcp-dialog"
        role="dialog"
        aria-label="MCP server"
        tabIndex={-1}
        onMouseDown={(e) => e.stopPropagation()}
        onKeyDown={(e) => e.key === 'Escape' && close()}
      >
        <h2>MCP server</h2>
        <p>
          Lets an AI agent such as Claude Code use your readers: send APDUs, explore cards and
          insert virtual cards. Everything it sends shows in the trace, tagged <code>mcp</code>.
        </p>

        <label className="option">
          <input
            type="checkbox"
            checked={status.enabled}
            onChange={(e) => configure({ enabled: e.target.checked })}
          />
          <span>Let agents on this computer connect</span>
        </label>
        <label className="option">
          <input
            type="checkbox"
            checked={status.allowWrites}
            onChange={(e) => configure({ allowWrites: e.target.checked })}
          />
          <span>
            Allow commands that can change a card in a hardware reader
            <small>
              While this is off, only commands that read go to a real card: a wrong PIN or a write
              can't be undone. Virtual cards take any command. This is turned off again each time
              Card Spy starts.
            </small>
          </span>
        </label>

        {problem && <p className="mcp-problem">{problem}</p>}

        {status.running && (
          <>
            <p>
              Listening on <code>{status.url}</code>, for this computer only. To add it to Claude
              Code, run:
            </p>
            <div className="mcp-command">
              <code>{command}</code>
              <button
                className="icon-btn"
                title={copied ? 'Copied' : 'Copy command'}
                onClick={() => {
                  void navigator.clipboard.writeText(command);
                  setCopied(true);
                  setTimeout(() => setCopied(false), 1200);
                }}
              >
                <Icon name={copied ? 'check' : 'copy'} size={12} />
              </button>
            </div>
            <p>
              Another client needs the same URL and <code>Authorization</code> header. The token
              lets a program use your readers, so keep it to yourself.
            </p>
          </>
        )}

        <p>
          What an agent reads from a card, such as a card number or a name, is sent to the company
          that runs its model.
        </p>

        <div className="buttons">
          <button type="button" className="btn primary" onClick={close}>
            Done
          </button>
        </div>
      </div>
    </div>
  );
}
