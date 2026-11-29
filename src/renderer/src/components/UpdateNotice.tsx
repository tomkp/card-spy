import { useEffect, useState } from 'react';
import type { UpdateStatus } from '@shared/types';

/** In the status bar: nothing until there is something to say about a new version. */
export function UpdateNotice() {
  const [status, setStatus] = useState<UpdateStatus>();
  useEffect(() => {
    // Listen before asking, so a change while the answer is on its way isn't lost.
    const stop = window.cardspy.onUpdateChanged(setStatus);
    void window.cardspy.getUpdateStatus().then((first) => setStatus((now) => now ?? first));
    return stop;
  }, []);

  switch (status?.state) {
    case 'checking':
      return <span>Checking for updates…</span>;
    case 'current':
      return <span>Card Spy {status.version} is up to date</span>;
    case 'downloading':
      return (
        <span>
          Downloading Card Spy {status.version}… {status.percent}%
        </span>
      );
    case 'ready':
      return (
        <button
          className="statusbar-link update-ready"
          title={`Card Spy ${status.version} is installed when you quit. Click to restart now.`}
          onClick={() => void window.cardspy.installUpdate()}
        >
          Restart to update to {status.version}
        </button>
      );
    case 'available':
      return (
        <a
          className="statusbar-link update-ready"
          href={status.url}
          target="_blank"
          rel="noreferrer"
          title="Open the download page"
        >
          Card Spy {status.version} is available
        </a>
      );
    case 'failed':
      return (
        <span className="update-failed" title={status.message}>
          Couldn't check for updates
        </span>
      );
    default:
      return null;
  }
}
