#!/bin/sh
set -eu

# Compose shares this read-only file with the two trusted application containers.
password_file=/run/research-db/password
if [ "${1:-}" = postgres ]; then
    if [ ! -s "$password_file" ]; then
        if [ -s "$PGDATA/PG_VERSION" ]; then
            echo "The database exists but its matching credential volume is missing." >&2
            exit 1
        fi
        (umask 077; od -v -An -N32 -tx1 /dev/urandom | tr -d ' \n' > "$password_file.new")
        test "$(wc -c < "$password_file.new")" -eq 64
        chmod 0444 "$password_file.new"
        mv "$password_file.new" "$password_file"
    fi
    # The application connects as the database owner, distinct from the bootstrap superuser.
    POSTGRES_PASSWORD=$(od -v -An -N32 -tx1 /dev/urandom | tr -d ' \n')
    export POSTGRES_PASSWORD
    exec /usr/local/bin/docker-entrypoint.sh "$@"
fi

if [ -n "${RESEARCH_DATABASE_PASSWORD_FILE:-}" ]; then
    password=$(cat "$RESEARCH_DATABASE_PASSWORD_FILE")
    test -n "$password"
    RESEARCH_DATABASE_URL="postgresql+psycopg://research:${password}@db:5432/research"
    export RESEARCH_DATABASE_URL
fi
exec "$@"
