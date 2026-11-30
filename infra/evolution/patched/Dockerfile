# Evolution API 2.3.8 with one fix to Baileys 7.0.0-rc.9 (the WhatsApp library inside it).
#
# The bug: on most sends to a chat on WhatsApp's hidden "@lid" ids, Baileys force-refreshes the
# encryption session with the contact's phone (`assertSessions(lids, true)`). Each send then
# opens a new session the phone hasn't seen, and iPhones show "Waiting for this message" for good.
# Reported upstream: https://github.com/WhiskeySockets/Baileys/pull/2902 (not released yet).
#
# The fix: check those sessions instead of forcing new ones (`assertSessions(lids, false)`), as
# Baileys already does for every other recipient. A missing session is still created.
# Remove this image once Evolution ships a Baileys release with the upstream fix.
FROM evoapicloud/evolution-api:v2.3.8

COPY patch-baileys.sh /tmp/patch-baileys.sh
RUN sh /tmp/patch-baileys.sh /evolution/node_modules && rm /tmp/patch-baileys.sh
