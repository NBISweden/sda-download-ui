#!/bin/sh
# Seeds a dataset whose files have very long and deeply nested paths, for
# checking how the UI renders them. Reuses the archived object and metadata
# created by seed.sh, so the files are downloadable.
set -e

SEED_MARKER="/shared/.download_v2_long_paths_seeded"

if [ -f "$SEED_MARKER" ]; then
  echo "Long-paths dataset already seeded, skipping."
  exit 0
fi

echo "=== Seeding long-paths dataset ==="

# HEADER_HEX, ARCHIVE_SIZE, DECRYPTED_SIZE, *_CHECKSUM from seed.sh
. /shared/seed_metadata.env
export HEADER_HEX ARCHIVE_SIZE DECRYPTED_SIZE ARCHIVE_CHECKSUM DECRYPTED_CHECKSUM

python3 << 'PYEOF'
import os

DATASET = "long-paths-dataset"
TITLE = ("Dataset with very long file paths to check wrapping and truncation "
         "in tables, breadcrumbs and download dialogs")
USER = "integration_test@example.org"
e = os.environ

seg = "a_rather_long_directory_name_with_many_words_in_it"
paths = [
    # deep nesting, growing length (~100 to ~2000 chars)
    "/".join([seg] * n) + f"/sample_{n:02d}.bam.c4gh"
    for n in (2, 5, 10, 20, 38)
]
paths += [
    # one long segment with no separators to break on
    "x" * 600 + ".vcf.gz.c4gh",
    # many short levels
    "/".join(f"d{i}" for i in range(150)) + "/file.txt.c4gh",
    # long file name in a shallow folder
    "results/" + "_".join(["very_long_filename_part"] * 30) + ".csv.c4gh",
    # spaces, dashes and non-ASCII
    "Projekt Översikt/" + "/".join(["mätdata från sjukhus – 2024 års kohort"] * 8)
    + "/rådata (slutlig version).tsv.c4gh",
    # a short one for comparison
    "short.txt.c4gh",
]

def sq(s):
    return s.replace("'", "''")

with open("/tmp/long_paths.sql", "w") as f:
    f.write("BEGIN;\n")
    f.write(f"INSERT INTO sda.datasets (stable_id, title) VALUES "
            f"('{DATASET}', '{sq(TITLE)}') ON CONFLICT (stable_id) DO NOTHING;\n")
    for i, p in enumerate(paths):
        uuid = f"aaaaaaaa-bbbb-cccc-ffff-{i:012d}"
        f.write(f"""
INSERT INTO sda.files (
  id, stable_id, submission_user, submission_file_path,
  archive_file_path, archive_location, archive_file_size, decrypted_file_size,
  header, encryption_method
) VALUES (
  '{uuid}', 'EGAF-LONG-{i:04d}', '{USER}', '{sq(p)}',
  'test-file.c4gh', 'http://s3:9000/archive',
  {e["ARCHIVE_SIZE"]}, {e["DECRYPTED_SIZE"]}, '{e["HEADER_HEX"]}', 'CRYPT4GH'
) ON CONFLICT (id) DO UPDATE SET submission_file_path = EXCLUDED.submission_file_path;

INSERT INTO sda.file_dataset (file_id, dataset_id)
  SELECT '{uuid}'::uuid, d.id FROM sda.datasets d WHERE d.stable_id = '{DATASET}'
  ON CONFLICT DO NOTHING;

DELETE FROM sda.checksums WHERE file_id = '{uuid}';
INSERT INTO sda.checksums (file_id, checksum, type, source) VALUES
  ('{uuid}', '{e["ARCHIVE_CHECKSUM"]}', 'SHA256', 'ARCHIVED'),
  ('{uuid}', '{e["DECRYPTED_CHECKSUM"]}', 'SHA256', 'UNENCRYPTED');
""")
    f.write("COMMIT;\n")

print("Path lengths:", sorted(len(p) for p in paths))
PYEOF

pg_isready -h postgres -p 5432 -U postgres >/dev/null
psql -q -h postgres -U postgres -d sda -v ON_ERROR_STOP=1 -f /tmp/long_paths.sql >/dev/null

touch "$SEED_MARKER"
echo "=== Long-paths dataset seed complete (long-paths-dataset) ==="
