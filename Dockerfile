# Backend (also serves the web pages). Works on Fly.io, Railway, a VM, etc.
FROM node:22-alpine
WORKDIR /app
COPY package.json ./
COPY server ./server
COPY docs ./docs
ENV PORT=8787 DATA_DIR=/data
VOLUME ["/data"]
EXPOSE 8787
CMD ["node", "server/server.js"]
