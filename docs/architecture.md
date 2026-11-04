# SeatLock architecture

Week-2 picture: V0 and V1 are built and measured against each other. Week 3 adds the
reconciler, the SSE seat stream and the V2 gate — this file is updated then, not rewritten.

## Components

```mermaid
flowchart LR
  subgraph client["Load generator (k6, host)"]
    HERD["herd.js<br/>K students, one section, t=0"]
    BASE["baseline.js<br/>100 VUs, 80/20 skew"]
  end

  subgraph app["NestJS API :3001 (host, one process)"]
    AUTH["AuthModule<br/>JWT + RBAC"]
    CAT["Courses / Sections<br/>catalogue"]
    REG["RegistrationService<br/>SEAT_STRATEGY = v0 | v1 | v1b | v2"]
    MET["/metrics<br/>prom-client"]
  end

  subgraph data["Docker: infra/docker-compose.yml"]
    MONGO[("MongoDB 7<br/>single-node replica set rs0")]
    REDIS[("Redis 7")]
  end

  WEB["Next.js web :3000"]

  HERD -->|"POST /registrations"| REG
  BASE -->|"POST /registrations"| REG
  WEB --> AUTH
  WEB --> CAT
  WEB --> REG
  REG -->|"read seat, check, write"| MONGO
  REG -.->|"V2 only"| REDIS
  MET -->|scrape| MONGO
```

Why a single-node replica set rather than a standalone `mongod`: transactions
and change streams require it, and V1's correctness argument depends on
`withTransaction`. The member is advertised as `localhost:27017` inside the
replica set so host-run processes can connect with `directConnection=true`; a
containerised API would need the RS re-initiated with reachable hostnames — which
is why `api` and `web` still run on the host.

Docker publishes Mongo on **27018**, and every URI pins **127.0.0.1** rather than
`localhost`. Both are deliberate. This machine had a native standalone MongoDB
Windows service on `127.0.0.1:27017`, and Node's happy-eyeballs picks `::1` or
`127.0.0.1` per socket, so `localhost:27017` reached the `rs0` container on some
connections and the standalone on others — which showed up under concurrent load
as `Transaction numbers are only allowed on a replica set member or mongos` and
`section not found`. That service is now stopped and disabled, so nothing is
racing for 27017 today; the port split stays anyway, because "one container per
port you control" is cheaper to keep than to re-diagnose if a MongoDB install
ever returns.

## The claim path (V0, the control)

```mermaid
sequenceDiagram
  participant S as student (one of K)
  participant R as RegistrationService
  participant M as MongoDB

  S->>R: POST /registrations {sectionId}
  R->>M: findById(sectionId)
  M-->>R: {seatsBooked: 0, capacity: 1}
  Note over R: seatsBooked < capacity → proceed
  R->>M: updateOne({_id}, {$inc: {seatsBooked: 1}})
  R->>M: insertOne(registration)
  M-->>R: ok
  R-->>S: 201
```

Every concurrent request interleaves between the read and the write, so all of
them see the same `seatsBooked` and all of them decide they may proceed. Nothing
in this path is atomic across the two documents; the unique index on
`(studentId, sectionId)` stops one student double-booking, but nothing stops
*K different students* from taking the same seat. Measured: 54 winners on a
1-seat section (54, 54 and 92 across three runs — the count depends on how many
reads slip in before the first write lands) and 367 registrations on a 30-seat
section ([`v0-gate.md`](./report/v0-gate.md)).

## The measurement loop

```mermaid
flowchart LR
  SEED["pnpm seed<br/>deterministic, SEED=42"] --> RUN["k6 profile<br/>herd | baseline"]
  RUN -->|"results JSON"| RES["load/results/*.json"]
  RUN -->|"live"| API["API"]
  API --> DB[("Mongo")]
  RES --> VERDICT["verify from Mongo:<br/>active vs capacity"]
  DB --> VERDICT
  VERDICT --> DOC["docs/report/*.md"]
```

Two rules the campaign depends on:

1. **A run starts from a fresh `pnpm seed`.** The catalog saturates in seconds;
   comparing V1 against a V0 run that already consumed the seats is meaningless.
2. **Oversell is verified from Mongo, never from API responses.** The API can
   return 201 for a claim the database should have rejected — that is the whole
   bug. `active(s) ≤ capacity(s)` is a property of the data.

## Where the versions differ

| Version | Deciding authority | Atomic? | Known failure |
|---|---|---|---|
| V0 | application code, read-then-write | no | oversell under simultaneity |
| V1 | Mongo transaction (snapshot read + guard + inc + insert) | yes | write conflicts / retry storm on hot docs |
| V1b | single-document `$expr` guard + compensation | yes | leaked seat if the process dies between guard and insert |
| V2 | Redis Lua budget, Mongo as witness | yes (Redis), eventually consistent (Mongo) | drift after crash until the reconciler runs |

The interesting output of the campaign is not "V1 has zero oversell" — it is
where the bottleneck *moves*, and what the fix costs at p99.
