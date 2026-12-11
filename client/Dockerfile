# The SSH tunnel from the entry host to the server's gateway.
FROM alpine:3.25@sha256:69447917796609cfd4bc55d0e4989e311549510ca3c5ee4eb768e25dce5f78bc

RUN apk add --no-cache openssh-client-default

COPY tunnel.sh /usr/local/bin/tunnel.sh
RUN chmod 0755 /usr/local/bin/tunnel.sh

EXPOSE 3010
ENTRYPOINT ["/usr/local/bin/tunnel.sh"]
