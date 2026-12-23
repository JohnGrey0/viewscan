FROM node:22.14-alpine

WORKDIR /app
# No dependencies: the server and the page are plain files.
COPY --chown=node:node package.json server.js ./
COPY --chown=node:node public ./public
RUN chmod -R a+rX /app && mkdir -p /cache && chown node:node /cache

ENV PORT=8080 \
    HOST=0.0.0.0 \
    SCANS_DIR=/scans \
    CACHE_DIR=/cache

USER node
EXPOSE 8080
CMD ["node", "server.js"]
