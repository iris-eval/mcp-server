# Your data: what Iris keeps, and how to back it up

Iris keeps what it records on your machine, in one folder: your Iris home, `~/.iris` unless `IRIS_HOME` names another. A backup is one command, safe while your MCP clients keep running Iris, and a restore puts one back after it has kept a copy of what it replaces.

```bash
npx -y @iris-eval/mcp-server backup
npx -y @iris-eval/mcp-server restore --list
npx -y @iris-eval/mcp-server restore ~/.iris/backups/iris-backup-20261223T234429Z.db
```

## What is in your Iris home

| File | What it holds | In a backup |
|---|---|---|
| `iris.db`, with `iris.db-wal` and `iris.db-shm` beside it while a server runs | Every trace (its input and output as they were sent), evaluation, label, run and dataset case. `--db-path` or `IRIS_DB_PATH` can put it elsewhere | Yes |
| `config.json` | Your settings | No |
| `custom-rules.json` | The rules you deployed | No |
| `audit.log` | A record of each change to your deployed rules, appended to as each is made | No |
| `preferences.json` | The dashboard's preferences | No |
| `runtime.json` | The port the dashboard listens on, its process id and when it started, written each time a server starts with `--dashboard` so a client on this machine can find it | No |
| `demo.db` (with `-wal` and `-shm`), `demo-preferences.json`, `demo-custom-rules.json`, `demo-audit.log` | What `--demo` shows, and what you change while exploring it, kept apart from your own files; `--demo-clear` deletes them | No |
| `backups/` | The backups `iris-eval backup` wrote | |
| `iris.db.<from>-to-<to>.<time>.bak` | The copy Iris took before a release migrated the database | |
| `iris.db.<release>-before-restore.<time>.bak` | The copy Iris took before a restore replaced the database | |
| `iris.db.restoring-<time>-<random>`, and a name that ends `.partial-<random>` | What a restore or a copy left when it stopped before it finished; the next start, restore or retention sweep deletes the ones beside the database once they are an hour old | |

A backup is of the database. The four files after it in the table are configuration: copy them yourself to move a whole install, and a restore leaves them as they are. The audit log in particular is a record of changes, so an older one put back would erase the changes made since.

## Back it up

```bash
npx -y @iris-eval/mcp-server backup
```

```
iris-eval backup: wrote /home/you/.iris/backups/iris-backup-20261223T234429Z.db (86.9 MB): 10,000 traces and 0 evaluations (schema 24 of 24, last migrated by Iris 0.25.0), checked with SQLite's integrity_check.
It is in /home/you/.iris/backups, on the same disk as the database: a copy on another disk or machine is what protects against losing this one.
Not in it: config.json, custom-rules.json (deployed rules), audit.log and preferences.json in /home/you/.iris. Copy them yourself to move a whole install.
```

- **Safe while servers run.** The backup is a consistent snapshot of the database, the writes still in its write-ahead log included, taken with SQLite's `VACUUM INTO` in one read transaction. Servers keep reading and writing meanwhile. On an Intel Core i9-12900HK laptop, with another process storing a trace every 5 ms, a backup of an 87 MB database took 0.6 to 1.0 s, and no write that arrived during it waited more than 9 ms.
- **Checked before it gets its name.** The copy is written as `<file>.partial-<random>`, read back with SQLite's `integrity_check`, synced to disk, and then renamed. A backup that fails, or is stopped, leaves nothing under the name it was given, and the next backup to the same place deletes what a stopped one left once it is an hour old. `integrity_check` reads every page and index for damage to the file's structure; SQLite keeps no checksum of the values stored, so a changed byte inside one is beyond what it can find.
- **Compact.** The file is in SQLite's rollback-journal mode with no free pages, so it opens read-only without SQLite writing any file beside it, and carries no deleted text left on a free page.
- **As it is.** A backup applies no migration: a backup of a database an older release wrote is that database, and restoring it puts it back as it was.
- **Every tenant.** A backup holds every tenant in the file. An Iris server you run yourself stores everything under one tenant, `local`. When a file holds more than one, the output names each with its count of traces.

By default the backup goes to `backups/` in your Iris home, named for the time it was taken, and not to the folder the command runs from: a backup holds every trace verbatim, and a backup inside a project folder is one `git add .` away from being published. A database other than the default `iris.db` in your Iris home gets a tag in the name, eight characters derived from its full path (`iris-3f2a9c1b-backup-<time>.db`), so the backups of two databases named `iris.db` stay apart: `restore --list` and `--purge` on one of them reach its own backups and leave the other's. Name a file to write it elsewhere:

```bash
npx -y @iris-eval/mcp-server backup /mnt/external/iris-2026-12-23.db
```

It refuses to replace a file that exists unless you add `--force`, and it refuses the database itself and the files SQLite keeps beside it, `--force` or not, by any path that reaches them: a hard link, a symbolic link and a network path to this machine included. Before it writes, it checks the disk has room for the copy and 64 MB to spare.

**Keep one copy elsewhere.** A backup in `backups/` is on the same disk as the database, so it protects against a mistake (a wrong `--purge`, a bad restore, a release you want to leave) and not against losing the disk. Copy the file to another disk or machine for that.

## Restore

1. Close the MCP clients that run Iris, and stop any other Iris process, the dashboard included.
2. Run restore on the backup:

   ```bash
   npx -y @iris-eval/mcp-server restore ~/.iris/backups/iris-backup-20261223T234429Z.db
   ```

3. Start your clients again.

Restore refuses while an Iris server has the database open, idle or writing, or another program is reading or writing it through SQLite; it names the reason and changes nothing. It checks this by asking SQLite for an exclusive lock on the file: every Iris server holds a lock on it from the moment it starts, and so does any program reading it through SQLite. A program that has the file open without reading it through SQLite holds none, and reads the restored file when it next reads.

What it does, in order:

1. **Checks the backup.** It must be a SQLite file and an Iris database, in a schema this release can read. A backup a newer release migrated past what this one reads is refused with the release that can restore it.
2. **Checks the room.** The disk must hold a copy of the backup, a copy of the database it replaces, and the write itself: about twice the backup's size, plus the database's, plus 64 MB.
3. **Stages the backup** beside the database and checks the copy with SQLite's `integrity_check`. The file you named is read and left as it was (SQLite may create its `-wal` and `-shm` beside a file in WAL mode, such as a copy of a database made by hand; the backups Iris writes are not in WAL mode).
4. **Keeps the database it replaces**, as `iris.db.<release>-before-restore.<time>.bak`, the writes still in its write-ahead log included. The copy is written under a temporary name and given its name once it is whole, so a restore stopped here leaves no copy that is listed as one to restore, or counted among the three kept.
5. **Writes the backup into the database** with SQLite's online backup API: one transaction through the database's own write-ahead log, which SQLite commits whole or not at all. Stopped or killed during the write, the database reads back as it was before the restore, or as the backup, and not as a mix of the two (Iris's tests kill a restore in the middle of the write, with pages already in the log, and just after it commits: it reads back as it was, and then as the backup). The file keeps its place on disk, so nothing that holds it open is left writing to a file that is no longer there.
6. **Reads it back:** the pages written, the migrations, the counts of traces and evaluations, and SQLite's `quick_check`.

```
iris-eval restore: restored /home/you/.iris/iris.db from /home/you/.iris/backups/iris-backup-20261223T234350Z.db: 10,000 traces and 0 evaluations (schema 24 of 24, last migrated by Iris 0.25.0). It replaced 10,000 traces and 0 evaluations.
The database it replaced is kept at /home/you/.iris/iris.db.0.25.0-before-restore.20261223T234432Z.bak; to undo, run iris-eval restore on it.
Deployed rules, the audit log, config.json and preferences in /home/you/.iris were not changed.
iris-eval restore: 1,000 traces and 0 evaluations in it are older than retention.days (30), and the next server start deletes them. To keep them, raise retention.days in config.json (0 keeps everything) before you start Iris.
```

The last line is on stderr; the others are on stdout.

- **Undo** is a restore of the copy it kept.
- **A backup an older release wrote** is restored as it is. The next start migrates it, after copying it beside the database, as an upgrade does. Restoring such a backup is also how you go back to an older release ([Downgrading](https://github.com/iris-eval/mcp-server#downgrading)).
- **Retention applies to what you restore.** When the backup holds traces or evaluations older than `retention.days`, restore says how many on stderr: the next server start deletes them, as it would any others. The pinned baseline run is kept past the window, as it is in the database. To keep everything, raise `retention.days` in `config.json` (`0` keeps everything) before you start Iris.
- **A process that opened the database during the restore** is reported in a line on stderr: restart your clients so each reads the restored file.
- **On Node's built-in SQLite** (`IRIS_SQLITE_DRIVER=node`, or the fallback when `better-sqlite3` cannot load), the write needs `node:sqlite`'s backup function, which Node 22.16 and 23.8 added. On Node 22.13 to 22.15 and 23.0 to 23.7, restore says so before it does anything; run it on Node 22.16 or a later 22, Node 23.8 or later, or with the native driver.

`restore --list` shows what there is to restore, newest at the top, each labelled: your backup, taken before an upgrade, taken before a restore. Under their own headings it then names what a restore or copy that was stopped part-way left beside the database, or a stopped backup left in `backups/`, each with what deletes it (`--purge` deletes them all), and the backups in `backups/` of another database. What a stopped backup left beside a file you named is deleted by the next backup to that file once it is an hour old.

```
2026-12-23T23:44:32.000Z    86.9 MB  taken before a restore (schema of Iris 0.25.0)
    /home/you/.iris/iris.db.0.25.0-before-restore.20261223T234432Z.bak
2026-12-23T23:44:29.000Z    86.9 MB  your backup
    /home/you/.iris/backups/iris-backup-20261223T234429Z.db
2026-12-23T23:43:50.000Z    86.9 MB  your backup
    /home/you/.iris/backups/iris-backup-20261223T234350Z.db
Restore one with iris-eval restore <path>.
```

## The copies Iris keeps

| Copy | Where | Kept | The retention sweep | `--purge` |
|---|---|---|---|---|
| Before an upgrade | `iris.db.<from>-to-<to>.<time>.bak`, beside the database | The newest three | Deletes one older than `retention.days` | Deletes it |
| Before a restore | `iris.db.<release>-before-restore.<time>.bak`, beside the database | The newest three | Deletes one older than `retention.days` | Deletes it |
| Your backup | `backups/` in your Iris home | Each one, until you delete it | Leaves it | Deletes this database's, and names each |
| A backup to a file you named | Where you named | Each one | Leaves it | Leaves it |

Each kind is counted on its own, so three restores in a row cannot push out the copy taken before an upgrade.

The retention sweep leaves your backups alone: they are copies you made on purpose, kept where you chose. `--purge` deletes the database's backups that `backup` wrote to `backups/`, naming each file, and says that a backup you wrote to a file you named is kept: that one is yours to delete. Another database's backups in `backups/` are kept too, and the purge says how many.

What a restore or copy that was stopped part-way left beside the database is deleted once it is an hour old, by the next start of Iris, the next restore or the retention sweep, and at once by `--purge`.

## Removing everything

Stop every Iris process, then:

```bash
npx -y @iris-eval/mcp-server --purge
```

It deletes every stored trace, span and evaluation, of every tenant in the file, compacts the database and truncates its write-ahead log so the deleted text is gone from the file, and deletes the copies of the database Iris took, its backups in `backups/`, and what a stopped restore or copy left beside the database. Kept: deployed rules, the audit log and preferences; in the database, the verdict labels with their notes, the datasets with their cases, the runs and which of them is the pinned baseline, and the relevance judge's daily spend; and a backup you wrote to a file you named.

## Moving to another machine

1. On the old machine: `npx -y @iris-eval/mcp-server backup`, and copy the backup with `config.json`, `custom-rules.json` and `preferences.json` from your Iris home (and `audit.log`, to keep the record of rule changes).
2. On the new machine: put the four files in its Iris home, then `npx -y @iris-eval/mcp-server restore <the backup>`.
3. `npx -y @iris-eval/mcp-server install <client>` for each MCP client.

## Who can read these files

Iris does not encrypt what it stores. The database holds trace inputs and outputs verbatim, and so does every backup and copy of it, so treat each like the database: put your Iris home on an encrypted disk or volume (FileVault, BitLocker, LUKS, or an encrypted cloud volume for the Docker image's `/data` mount), and copy a backup to a place you would keep the database.

- **Linux and macOS:** the database, each backup and each copy are created owner-only (mode 600), and the Iris home and its `backups/` folder mode 700.
- **Windows:** a file has no such mode. Iris sets no permissions of its own there: each file takes the access list of the folder it is created in. For an Iris home under your user profile that is the profile's list, which by default grants your account, SYSTEM and the Administrators group. A backup you write to another folder takes that folder's list.
