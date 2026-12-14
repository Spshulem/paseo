# OpenAGI Supervisor

Manage your coding agents from one unified conversation inside Paseo. The Supervisor
screen combines the shared OpenAGI supervisor chat, a live decision card deck above the
composer, session search across recent scans and cached transcripts, and progressive
notification and pull request preferences.

Run this plugin on the computer running OpenAGI. It reads the local OpenAGI owner
credential from `~/.openagi/.env` on that computer; credentials never go to the phone.
`OPENAGI_DATA_DIR` selects another data directory and `OPENAGI_URL` selects an HTTPS
endpoint or a loopback address. A paired OpenAGI worker must have working main
authorization. Use a Paseo client and daemon supporting plugins (0.15.4 or
0.16.0-beta.1 and later).

Decision cards update automatically as OpenAGI emits fleet and conversation events.
Out of the box, pull request auto-merging is off: tapping Merge PR verifies live PR
and CI status before merging, and watches CI when checks are still running. As repeated
routine choices emerge, Supervisor suggests optional cadence and slice preferences that
you can turn off at any time.

Messages are queued durably on the daemon computer. If a connection ends during a send,
the plugin asks you to check the shared conversation before resending and never replays
an uncertain message automatically.
