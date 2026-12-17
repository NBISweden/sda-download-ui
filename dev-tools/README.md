# Download API v2 - Local Development

Dev stack for building applications against the sda-download v2 API. It
includes, `sda-download`, `sda-auth`, `ls-aai-mock`, their dependencies
and scripts to populate the database and the s3 inbox with mock data for
testing. This is a modified version of the stack from
[this](https://github.com/neicnordic/sensitive-data-archive/pull/2368)
PR.

There are two mock services included for issuing tokens:

- The `mockauth` is a python script that serves tokens directly from a
  `/token` endpoint. These work with the dataset initialized by
  `seed.sh`. This is great for developing all website functionality
  except the login flow that involves `sda-auth`.

- The `sda-auth` and `ls-aai-mock` stack included here is the more
  realistic mock that mirrors closely what is used in production to
  fetch tokens. This can be used for [developing the login flow of the
  website](https://github.com/neicnordic/sensitive-data-archive/blob/example/use-sda-auth-for-download-webapp/sda/cmd/auth/auth2webapp.md)
  once the necessary modifications in `sda-auth` are merged in the sda
  repository. The website will ultimately work with this stack.

Both mock oidc services above will serve tokens that work with
`sda-download-v2` but at the moment only the `mockauth` token contains
visas that grant access to the test dataset.

## Quick Start

Create a fresh `config.yaml` instance:

``` bash
cp config.yaml.example config.yaml
```

### With `mockauth` only

``` bash
# Start all services
docker compose -f sda-dev-stack.yml up -d
```

``` bash
# Get a token
TOKEN=$(curl -s http://localhost:8001/tokens | jq -r '.[0]')

# List datasets
curl -H "Authorization: Bearer $TOKEN" http://localhost:8085/datasets

# List files in dataset
curl -H "Authorization: Bearer $TOKEN" http://localhost:8085/datasets/EGAD00000000001/files
```

### With `sda-auth` and `ls-aai-mock`

To save on resources, the `sda-auth` stack is not started by default but
activated as a profile. In order to do so, first uncomment the following
line from `config.yaml`:

``` yaml
jwt:
  pubkey-path: "/shared/keys/pub/"
  # pubkey-url: "http://localhost:8800/oidc/jwk"
  allow-all-data: false
```

and then change

``` yaml
userinfo-url: "http://mockauth:8000/userinfo"
```

to

``` yaml
userinfo-url: "http://localhost:8800/oidc/userinfo"
```

In the folder `aai-mock/clients` add a file `sdad.yml` containing the following configurations:

```
client-name: "sdad"
client-id: "<your-client-id>"
client-secret: "<your-client-secret>"
redirect-uris: ["http://localhost:3002/api/auth/callback/lsaai-oidc"]
token-endpoint-auth-method: "client_secret_basic"
scope: ["openid", "profile", "email", "ga4gh_passport_v1", "eduperson_entitlement"]
grant-types: ["authorization_code"]
post-logout-redirect-uris: ["http://localhost:3002/api/auth/login"]
access-token-validity-seconds: 2592000
```

When running the frontend the values for `client-id` and `client-secret` need to correspond with the values in your files `../secrets/frontend-oicd-client-id.txt` and `../secrets/frontend-oicd-client-secret.txt`.

Finally run:

``` bash
docker compose -f sda-dev-stack.yml --profile sda-auth up -d
```

## Services

| Service   | Port  | Description                                          |
|-----------|-------|------------------------------------------------------|
| download  | 8085  | Download API v2                                      |
| mockauth  | 8001  | Mock OIDC (JWKS, userinfo, /tokens)                  |
| postgres  | 15432 | PostgreSQL with SDA schema                           |
| garage    | 19000 | S3 storage (api at 19001)                        |
| reencrypt | 50051 | gRPC re-encryption for file downloads                |
| auth-aai  | 8801  | OpenIDConnect client for fetching tokens             |
| mock-aai  | 8800  | Mock LS-AAI OIDC server for issuing tokens and visas |

## Getting Tokens

### With mockauth

``` bash
# Token for integration_test@example.org (has access to all test datasets)
TOKEN=$(curl -s http://localhost:8001/tokens | jq -r '.[0]')
```

### With sda-auth

Manual flow:

Go to `http://localhost:8801` and follow the login flow, copy the second
token (the one for download) on the final page and paste it in a file.
Then `token=$(cat <filename>)` and use it the same way as described
above.

Note: since the token issued from `sda-auth`/`ls-aai-mock` contains no
granted visas for accessing the test dataset, if this token is used in
the examples of this document the expected response is an empty list.

Code handoff flow:

Description to be added when an `sda-auth` image with the feature
implemented is available.

## API Endpoints

Full documentation:
[sda/cmd/download/download.md](../../sda/cmd/download/download.md)

``` bash
# Health check
curl http://localhost:8085/health/ready

# List datasets
curl -H "Authorization: Bearer $TOKEN" http://localhost:8085/datasets

# Dataset details
curl -H "Authorization: Bearer $TOKEN" http://localhost:8085/datasets/EGAD00000000001

# List files in dataset
curl -H "Authorization: Bearer $TOKEN" http://localhost:8085/datasets/EGAD00000000001/files

# File metadata
curl -H "Authorization: Bearer $TOKEN" http://localhost:8085/files/EGAF00000000001

# DRS object resolution
curl -H "Authorization: Bearer $TOKEN" http://localhost:8085/objects/EGAD00000000001/test-file.c4gh

# Get the c4gh public key from the running stack
docker cp sda-download:/shared/c4gh.pub.pem /tmp/dev-c4gh.pub.pem
C4GH_KEY=$(base64 -w0 /tmp/dev-c4gh.pub.pem)

# Download a file (requires c4gh public key)
curl -H "Authorization: Bearer $TOKEN" \
     -H "X-C4GH-Public-Key: $C4GH_KEY" \
     http://localhost:8085/files/EGAF00000000001 -o file.c4gh

# Download content only (stable ETag, supports Range requests)
curl -H "Authorization: Bearer $TOKEN" \
     -H "X-C4GH-Public-Key: $C4GH_KEY" \
     http://localhost:8085/files/EGAF00000000001/content -o content.c4gh
```

## Test Data

The stack is pre-seeded with:

- **Datasets**: `EGAD00000000001` through `EGAD00000000120`
- **Files**:
  - `EGAF00000000001` (`test-file.c4gh`, 1000 bytes archived, 500 bytes decrypted)
  - Additional generated files distributed across the seeded datasets
- **User**: `integration_test@example.org` (submission user / file owner)

The mock OIDC token for `integration_test@example.org` includes visas for datasets `EGAD00000000001` through `EGAD00000000110`.

### Optional: seed large file

Sometimes it may be useful to include a large file into a dataset for testing e.g. partial downloads and resuming functionality. To achive this include the `seed-large-file` profile in the docker compose command. For example:

```bash
docker compose -f sda-dev-stack.yml --profile seed-large-file up -d
```

This will include a 2 GB file in dataset `EGAD00000000002`.

### Optional: seed large dataset

Sometimes it may be useful to include a large dataset for testing e.g. pagination. To achive this include the `seed-large-dataset` profile in the docker compose command. For example:

```bash
docker compose -f sda-dev-stack.yml --profile seed-large-file --profile seed-large-dataset up -d
```

This will include a 40k file dataset `EGAD00000040000`.

### Optional: seed mock BP dataset

This will seed a Big picture dummy dataset (only 57 files, ~842 MB) with a realistic folder structure which can be useful as mock data in case we deploy a test site or when we want to test the folder structure in downloaded datasets, e.g. when using the FileSystemAccess feature for chromium based browsers.
To achive this include the `seed-bp-mock-dataset` profile in the docker compose command. For example:

```bash
docker compose -f sda-dev-stack.yml --profile seed-bp-mock-dataset up -d
```

This will include the dataset `bp-Dataset-d6ummy-m3oc2k`.

### Optional: seed dataset with very long paths

To check how the UI renders long, deeply nested and non-ASCII file paths
(up to ~2000 characters), include the `seed-long-paths` profile:

```bash
docker compose -f sda-dev-stack.yml --profile seed-long-paths up -d
```

This will include the dataset `long-paths-dataset` (10 small files).

## Cleanup

``` bash
docker compose -f sda-dev-stack.yml down
```

or

``` bash
docker compose -f sda-dev-stack.yml --profile sda-auth down
```

## Versioning

By default the deployed sda stack version is set to the latest stable at
the time of writing. It is possible to change the stack version by
setting the image `TAG` variable as follows:

``` bash
TAG=PR2026-03-30 docker compose -f sda-dev-stack.yml up
```

Note that the [sensitive data archive
repository](https://github.com/neicnordic/sensitive-data-archive) builds
new images whenever a new PR is merged or opened.
