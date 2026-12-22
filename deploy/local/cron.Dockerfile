# Ledger - sidecar de cron (Alpine + crond + curl). Chama /api/cron/notify-emails
# a cada minuto; a agenda e o ativar/desativar sao decididos pela aplicacao.
FROM alpine:3.20

RUN apk add --no-cache curl tzdata

COPY deploy/local/cron-entrypoint.sh /usr/local/bin/ledger-cron
RUN chmod 755 /usr/local/bin/ledger-cron

ENTRYPOINT ["/bin/sh", "/usr/local/bin/ledger-cron"]
