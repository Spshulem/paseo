# Auto-resume

Continues a Claude or Codex conversation after a temporary capacity, rate, or usage limit.
The host keeps the schedule, so your phone can be offline. Open **Settings → your host → Plugins → Auto-resume** to see pending
retries, cancel one, or turn the feature off for that host. New failures are eligible;
installing the plugin does not revive older stopped conversations.

When the provider supplies a reset time, the retry waits until after it. Otherwise capacity
retries start at one minute and grow to thirty minutes; quota retries start at fifteen minutes
and grow to six hours. Requests are staggered. The load balancer continues choosing accounts;
average pool usage is not a reset time and is never used to delay a conversation.
The load balancer's model cooldown errors also schedule a retry, using its seconds or
milliseconds delay when supplied.

Each attempt sends a continuation into the saved chat. It does not replay the original prompt
or its attachments. Authentication, billing, context-length and permission errors need human
attention. New chat activity and archive cancel a waiting retry. Cancel from Auto-resume before
manually changing a waiting chat; the SDK's final status check and send are separate operations.
If a send cannot be confirmed, the plugin asks you to check the conversation instead of sending
the same continuation again. A host restart preserves waiting timers; a restart during dispatch
leaves that attempt for manual review.

Requires Paseo 0.15.4 or 0.16.0-beta.1 and Node 22. Each host needs
`$PASEO_HOME/plugin-data/auto-resume/connection.json` containing its local SDK `target`, expected
`serverId`, and the absolute `sdkRoot` of its Paseo installation (containing `node_modules`).
The plugin connects only to that configured host and stores schedules in its own `plugin-data`
directory. It uses Paseo's existing local CLI credential, restricted to the daemon's recorded
listening address; it does not copy or change credentials. It does not modify session registries
or load-balancer accounts. The chat notice uses
Paseo's plugin timeline; the durable schedule remains available in Auto-resume after a restart.
