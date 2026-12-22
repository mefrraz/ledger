# syntax=docker/dockerfile:1.7
#
# Ledger - imagem de producao self-hosted (Docker Compose).
# Multi-stage: deps -> builder -> prod-deps -> runner.
# A imagem nao contem segredos, dominios nem ficheiros .env.
# Build args: marca publica (por omissao EQX Folha de Serviço, com assets locais
# em public/brand/); NEXT_PUBLIC_* ficam embutidas no build do Next.js.
# Para outra marca, rebuild com --build-arg.

FROM node:20-alpine AS deps
WORKDIR /app
RUN apk add --no-cache libc6-compat
COPY package.json package-lock.json ./
RUN npm ci

FROM node:20-alpine AS builder
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1

# Marca EQX por defeito. Alterar exige rebuild da imagem.
ARG NEXT_PUBLIC_APP_NAME="EQX Folha de Serviço"
ARG NEXT_PUBLIC_APP_SHORT_NAME=EQX
ARG NEXT_PUBLIC_LOGO_URL=/brand/eqx-logo.svg
ARG NEXT_PUBLIC_FAVICON_URL=/brand/favicon_eqx.png
ARG NEXT_PUBLIC_ICON_192_URL=/brand/icon-192.png
ARG NEXT_PUBLIC_ICON_512_URL=/brand/icon-512.png
ARG NEXT_PUBLIC_BRAND_PRIMARY="#F1C411"
ARG NEXT_PUBLIC_BRAND_DARK="#1a1a1a"
ARG NEXT_PUBLIC_BRAND_SOFT="#54595F"
ARG NEXT_PUBLIC_BRAND_MUTED="#7A7A7A"
ARG NEXT_PUBLIC_BRAND_LIGHT="#CFCFCF"
ARG NEXT_PUBLIC_BRAND_PAGE="#F7F7F7"
ARG NEXT_PUBLIC_BRAND_SUCCESS="#61CE70"
ARG NEXT_PUBLIC_BRAND_OLIVE="#98C03E"
ARG NEXT_PUBLIC_EMAIL_ACCENT="#F1C411"
ARG NEXT_PUBLIC_EMAIL_BUTTON_TEXT="#1a1a1a"

ENV NEXT_PUBLIC_APP_NAME="$NEXT_PUBLIC_APP_NAME" \
    NEXT_PUBLIC_APP_SHORT_NAME="$NEXT_PUBLIC_APP_SHORT_NAME" \
    NEXT_PUBLIC_LOGO_URL="$NEXT_PUBLIC_LOGO_URL" \
    NEXT_PUBLIC_FAVICON_URL="$NEXT_PUBLIC_FAVICON_URL" \
    NEXT_PUBLIC_ICON_192_URL="$NEXT_PUBLIC_ICON_192_URL" \
    NEXT_PUBLIC_ICON_512_URL="$NEXT_PUBLIC_ICON_512_URL" \
    NEXT_PUBLIC_BRAND_PRIMARY="$NEXT_PUBLIC_BRAND_PRIMARY" \
    NEXT_PUBLIC_BRAND_DARK="$NEXT_PUBLIC_BRAND_DARK" \
    NEXT_PUBLIC_BRAND_SOFT="$NEXT_PUBLIC_BRAND_SOFT" \
    NEXT_PUBLIC_BRAND_MUTED="$NEXT_PUBLIC_BRAND_MUTED" \
    NEXT_PUBLIC_BRAND_LIGHT="$NEXT_PUBLIC_BRAND_LIGHT" \
    NEXT_PUBLIC_BRAND_PAGE="$NEXT_PUBLIC_BRAND_PAGE" \
    NEXT_PUBLIC_BRAND_SUCCESS="$NEXT_PUBLIC_BRAND_SUCCESS" \
    NEXT_PUBLIC_BRAND_OLIVE="$NEXT_PUBLIC_BRAND_OLIVE" \
    NEXT_PUBLIC_EMAIL_ACCENT="$NEXT_PUBLIC_EMAIL_ACCENT" \
    NEXT_PUBLIC_EMAIL_BUTTON_TEXT="$NEXT_PUBLIC_EMAIL_BUTTON_TEXT"

COPY --from=deps /app/node_modules ./node_modules
COPY . .
RUN npm run build

# Junta apenas o necessario para o runtime (sem cache de build).
RUN mkdir -p /out \
    && cp -a .next public package.json package-lock.json next.config.js tsconfig.json /out/ \
    && cp -a drizzle scripts /out/ \
    && rm -rf /out/.next/cache \
    && (for f in drizzle.config.ts drizzle.config.js drizzle.config.mjs; do if [ -f "$f" ]; then cp -a "$f" /out/; fi; done) \
    && chmod -R a+rX /out

FROM node:20-alpine AS prod-deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

FROM node:20-alpine AS runner
WORKDIR /app

ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    PORT=3000 \
    HOSTNAME=0.0.0.0 \
    STORAGE_DIR=/app/data/storage

COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=builder /out ./
COPY deploy/local/entrypoint.sh /usr/local/bin/ledger-entrypoint
COPY deploy/local/healthcheck.mjs /usr/local/bin/ledger-healthcheck.mjs

RUN apk add --no-cache libc6-compat \
    && addgroup -S -g 1001 ledger \
    && adduser -S -D -H -u 1001 -G ledger -h /home/ledger -s /sbin/nologin ledger \
    && chmod 755 /usr/local/bin/ledger-entrypoint /usr/local/bin/ledger-healthcheck.mjs \
    && mkdir -p /app/data/storage /app/.next/cache /home/ledger \
    && chown -R ledger:ledger /app/data /app/.next/cache /home/ledger

USER ledger
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=5 \
  CMD ["node", "/usr/local/bin/ledger-healthcheck.mjs"]

ENTRYPOINT ["/usr/local/bin/ledger-entrypoint"]
CMD ["npm", "start"]
