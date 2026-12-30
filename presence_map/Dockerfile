FROM ghcr.io/home-assistant/base:3.24
RUN apk add --no-cache python3 py3-aiohttp
WORKDIR /opt/presence_map
COPY app app
COPY web web
COPY run.sh /run.sh
RUN chmod a+x /run.sh
CMD ["/run.sh"]
