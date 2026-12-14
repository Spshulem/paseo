Shows one weekly account-average meter for each Claude and Codex load-balancer pool in Usage. Open a pool to see account plans, usage windows, separate reset times, routing availability, request attempts, and Codex credits.

Provider identities deduplicate logins that share a quota. Disabled logins remain included; unavailable data is explicitly excluded with coverage shown beside each average. Percentages give each unique account equal weight. They do not represent a shared token allowance across different plan sizes. Model-specific limits and time windows remain separate.

The host reads `~/.config/paseo-pooled-usage.json`. Local mode reads the management key from the configured CLIProxyAPI client file and calls the v8 management API over a loopback source address. Only fixed read-only provider profile/usage endpoints are called. SSH mode runs the bundled read-only collector on the load-balancer host using an existing SSH login. Management keys and provider tokens stay on the load-balancer host. No inference requests are made.

Paseo caches usage for five minutes. Checked shows the original measurement time. Proxy attempt counters include retries and reset with the process or credential replacement. Existing direct-login meters stay available. Pin the two pool averages in Usage and unpin individual-login meters to show only the pools in the sidebar.
