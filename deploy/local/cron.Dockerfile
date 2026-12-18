# Ledger - sidecar de cron (Alpine + crond + curl) para chamar /api/cron/notify-emails.
FROM alpine:3.20

RUN apk add --no-cache curl tzdata

COPY deploy/local/cron-entrypoint.sh /usr/local/bin/ledger-cron
RUN chmod 755 /usr/local/bin/ledger-cron

ENTRYPOINT ["/bin/sh", "/usr/local/bin/ledger-cron"]
