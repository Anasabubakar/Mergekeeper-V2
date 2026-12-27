FROM node:24-bookworm-slim
WORKDIR /app
RUN mkdir /data && chown node:node /data
COPY src ./src
COPY migrations ./migrations
COPY vps/*.mjs ./vps/
USER node
ENV HOST=0.0.0.0 PORT=8787 DB_PATH=/data/review.sqlite APP_KEY_FILE=/run/secrets/app.pem
HEALTHCHECK --interval=30s --timeout=5s CMD node -e "fetch('http://127.0.0.1:8787/health').then(r=>process.exit(r.ok?0:1))"
CMD ["node","vps/server.mjs"]
