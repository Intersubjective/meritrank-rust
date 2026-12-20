FROM rust:alpine AS compile
RUN apk add --no-cache cmake make gcc musl-dev perl

WORKDIR /usr/project

COPY Cargo.toml Cargo.lock ./
COPY core core
COPY service service

RUN cargo build --locked --release -p meritrank_service --bin meritrank_service

# PG listener must refuse startup without SCRAM password when the port is enabled.
RUN MERITRANK_PG_PORT=10235 MERITRANK_SERVER_ADDRESS=127.0.0.1 \
  sh -ec '\
    ec=0; \
    out=$(./target/release/meritrank_service 2>&1) || ec=$?; \
    echo "$out"; \
    test "$ec" -ne 0; \
    echo "$out" | grep -q MERITRANK_PG_PASSWORD; \
  '

FROM scratch
EXPOSE 10234 10235

ENV MERITRANK_SERVER_PORT=10234
ENV MERITRANK_SERVER_ADDRESS=127.0.0.1
ENV MERITRANK_NUM_WALKS=10000
ENV MERITRANK_ALPHA=0.85
ENV MERITRANK_ZERO_OPINION_NUM_WALKS=1000
ENV MERITRANK_TOP_NODES_LIMIT=100
ENV MERITRANK_ZERO_OPINION_FACTOR=0.2
ENV MERITRANK_SCORE_CLUSTERS_CACHE_SIZE=10240
ENV MERITRANK_SCORE_CLUSTERS_TIMEOUT=21600
ENV MERITRANK_SCORES_CACHE_SIZE=10240
ENV MERITRANK_SCORES_CACHE_TIMEOUT=3600
ENV MERITRANK_OMIT_NEG_EDGES_SCORES=false
ENV MERITRANK_FORCE_READ_GRAPH_CONN=false
ENV MERITRANK_NUM_SCORE_QUANTILES=100
ENV MERITRANK_SLEEP_DURATION_AFTER_PUBLISH_MS=10
ENV MERITRANK_SUBGRAPH_QUEUE_CAPACITY=1024

WORKDIR /srv
ENTRYPOINT [ "/srv/meritrank_service" ]
COPY --from=compile /usr/project/target/release/meritrank_service meritrank_service