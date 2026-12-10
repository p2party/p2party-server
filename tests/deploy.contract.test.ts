import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const deploy = readFileSync(
  join(repoRoot, "deploy", "ansible", "playbooks", "deploy.yml"),
  "utf8",
);
const initialSetup = readFileSync(
  join(repoRoot, "deploy", "ansible", "playbooks", "initial-setup.yml"),
  "utf8",
);
const productionVars = readFileSync(
  join(repoRoot, "deploy", "ansible", "group_vars", "production", "vars.yml"),
  "utf8",
);
const signalingCloudInit = readFileSync(
  join(
    repoRoot,
    "deploy",
    "terraform",
    "templates",
    "signaling_cloud_init.yaml.tpl",
  ),
  "utf8",
);
const setupCoturn = readFileSync(
  join(repoRoot, "deploy", "ansible", "playbooks", "setup-coturn.yml"),
  "utf8",
);
const turnserverConfig = readFileSync(
  join(repoRoot, "deploy", "ansible", "templates", "turnserver.conf.j2"),
  "utf8",
);
const prismaConfig = readFileSync(join(repoRoot, "prisma.config.ts"), "utf8");
const postgresTls = readFileSync(
  join(repoRoot, "deploy/ansible/playbooks/postgres-tls.yml"),
  "utf8",
);
const installPostgres = readFileSync(
  join(repoRoot, "deploy/ansible/playbooks/install-postgres.yml"),
  "utf8",
);
const signalingEnvironment = readFileSync(
  join(repoRoot, "deploy/ansible/templates/signaling.env.j2"),
  "utf8",
);
const caddyfile = readFileSync(
  join(repoRoot, "deploy/ansible/templates/Caddyfile.j2"),
  "utf8",
);
const journaldRetention = () =>
  readFileSync(
    join(repoRoot, "deploy/ansible/templates/journald-retention.conf.j2"),
    "utf8",
  );

interface PlaybookTask {
  name: string;
  import_tasks?: string;
  environment?: unknown;
  become_user?: string;
  failed_when?: unknown;
  block?: PlaybookTask[];
  rescue?: PlaybookTask[];
  always?: PlaybookTask[];
  file?: Record<string, unknown>;
  command?: { argv?: string[] };
  slurp?: Record<string, unknown>;
  loop?: string[] | string;
  vars?: Record<string, string>;
  template?: Record<string, unknown>;
  copy?: Record<string, unknown>;
  assert?: unknown;
  notify?: string;
  diff?: boolean;
  no_log?: boolean;
  systemd?: Record<string, unknown>;
  find?: { patterns?: string[] };
  fail?: { msg?: string };
  shell?: string;
  meta?: string;
  service?: Record<string, unknown>;
  stat?: Record<string, unknown>;
  when?: unknown;
}
interface Play {
  any_errors_fatal?: boolean;
  vars?: Record<string, string>;
  tasks: PlaybookTask[];
  handlers?: PlaybookTask[];
}

/** Tasks in execution order, with block, rescue and always sections expanded. */
const flatten = (tasks: PlaybookTask[]): PlaybookTask[] =>
  tasks.flatMap((t) => [
    t,
    ...flatten(t.block ?? []),
    ...flatten(t.rescue ?? []),
    ...flatten(t.always ?? []),
  ]);

/** The play of a playbook that contains the task named `name`. */
const playWithTask = (playbook: string, name: string): Play => {
  const plays = Bun.YAML.parse(playbook) as Partial<Play>[];
  const play = plays.find((p) =>
    flatten(p.tasks ?? []).some((t) => t.name === name),
  );
  if (!play) throw new Error(`no play has a task named ${name}`);
  return play as Play;
};

const task = (play: Play, name: string): PlaybookTask => {
  const found = flatten(play.tasks).find((t) => t.name === name);
  if (!found) throw new Error(`no task named ${name}`);
  return found;
};

/** Index of the task named `name` in execution order. */
const position = (play: Play, name: string): number => {
  const index = flatten(play.tasks).findIndex((t) => t.name === name);
  if (index < 0) throw new Error(`no task named ${name}`);
  return index;
};

describe("production deployment contract", () => {
  test("application-only releases verify the installed trust and current schema before workers stop", () => {
    const wrapper = readFileSync(join(repoRoot, "deploy/deploy.sh"), "utf8");
    expect(wrapper).toContain(
      '--limit signaling_production -e "application_only=true"',
    );
    expect(deploy).toContain(
      "import_playbook: postgres-tls.yml\n  when: not (application_only",
    );
    const trust = deploy.indexOf(
      "Verify the existing PostgreSQL certificate from the service account",
    );
    const status = deploy.indexOf(
      "Require current Prisma migrations before an application-only cutover",
    );
    const stop = deploy.indexOf(
      "- name: Stop and disable every signaling worker before migrating",
    );
    expect(trust).toBeGreaterThan(0);
    expect(status).toBeGreaterThan(trust);
    expect(status).toBeLessThan(stop);
    expect(deploy).toContain(
      "- name: Apply migrations against Postgres\n          when: not (application_only",
    );
    const check = readAnsible("files/check-provisioned-postgres.py");
    expect(check).toContain("ssl.PROTOCOL_TLS_CLIENT");
    expect(check).toContain("server_hostname=host");
    expect(check).toContain("load_verify_locations(cafile=ca)");
  });
  test("native validation is opt-in and gates its artifacts and database before worker cutover", () => {
    const pinned = readAnsible("tasks/prepare-ledger.yml");
    const environment = readAnsible("templates/signaling.env.j2");
    const included =
      'include_tasks: "{{ playbook_dir }}/../tasks/prepare-ledger.yml"';
    const guarded = "when: ledger_enabled | default(false) | bool";
    expect(environment).toContain(
      '{% if ledger_enabled | default(false) | bool %}\n{% include "ledger.env.j2" %}',
    );
    expect(readAnsible("templates/ledger.env.j2")).toContain(
      "LEDGER_ENABLED=true",
    );
    expect(deploy).toContain(included + "\n          " + guarded);
    expect(initialSetup).toContain(included + "\n      " + guarded);
    expect(pinned).toContain(
      "ledger_verifier_sha512 == '339cc68ac5889da1429c354612e8524baf53b0a6ad178c2463baac8c207ee45707fb362c3feeff1d1b8216d603acbf44244e7a7749073a06ba59c9ef96607dda'",
    );
    expect(pinned).toContain(
      "item.stat.checksum | default('') == item.item.sha",
    );
    const ci = Bun.YAML.parse(
      readFileSync(join(repoRoot, ".github/workflows/ci.yml"), "utf8"),
    ) as {
      jobs: {
        "native-ledger": {
          strategy: {
            matrix: { verifier: { release: string; revision: string }[] };
          };
        };
      };
    };
    const production = ci.jobs["native-ledger"].strategy.matrix.verifier.find(
      (entry) => entry.release === "production",
    );
    expect(production?.revision).toMatch(/^[0-9a-f]{40}$/);
    expect(pinned).toContain(
      `ledger_verifier_source_commit == '${production?.revision}'`,
    );
    expect(pinned).toContain("ansible_become: false");
    expect(pinned).toContain('become_user: "{{ app.user }}"');
    const prepare = deploy.indexOf(included);
    const preflight = deploy.indexOf("- --check-ledger-state");
    const stop = deploy.indexOf(
      "- name: Stop and disable every signaling worker before migrating",
    );
    const health = deploy.indexOf(
      "argv: \"{{ read_json.argv + [item ~ '/rpc/health'] }}\"",
    );
    expect(prepare).toBeGreaterThan(-1);
    expect(preflight).toBeGreaterThan(prepare);
    expect(stop).toBeGreaterThan(preflight);
    expect(health).toBeGreaterThan(stop);
  });
  test("the deploy playbook stops every worker before it migrates and installs the binary only after", () => {
    const play = playWithTask(deploy, "Apply migrations against Postgres");
    const tasks = flatten(play.tasks);
    const at = (name: string) => position(play, name);
    const prepare = "Prepare the release without touching the running workers";
    const discover = "Discover the signaling units to stop before migrating";
    const stop = "Stop and disable every signaling worker before migrating";
    const mark = "Mark that the binary on disk may not match the schema";
    const migrate = "Apply migrations against Postgres";
    const unmark = "Remove the marker now that the binary matches the schema";

    // With several hosts, a host whose stop fails ends the play everywhere:
    // the migration may not run while any worker anywhere serves.
    expect(play.any_errors_fatal).toBe(true);

    // Everything that can fail without touching the database happens in the
    // preparation block, before any worker is stopped, and stages the new
    // files away from the paths the running workers read.
    const preparation = task(play, prepare);
    const prepared = flatten(preparation.block ?? []).map(({ name }) => name);
    for (const name of [
      "Install exactly the audited migration dependencies",
      "Copy the migrations",
      "Copy the Prisma config",
      "Stage the compiled binary",
      "Stage the signaling environment file",
      "Validate the staged environment as the signaling worker",
      "Stage the private migration environment",
      "Stage the systemd unit files",
      "Validate the candidate Caddy configuration",
    ])
      expect(prepared, name).toContain(name);
    expect(at(prepare)).toBeLessThan(at(discover));
    const preparedFailure = preparation.rescue?.find(
      ({ name }) => name === "Report that preparing the release failed",
    )?.fail?.msg;
    expect(preparedFailure).toContain(
      "Preparation failed before this run stopped any signaling worker",
    );
    expect(preparedFailure).toContain("An earlier deploy left");

    // Every installed unit, the legacy cloud-init name included, is stopped
    // and disabled: Restart=always does not restart a stopped unit and a
    // disabled one does not start at boot.
    expect(task(play, discover).find?.patterns).toEqual([
      "p2party-signaling.service",
      "p2party-signaling-*.service",
    ]);
    expect(task(play, stop).systemd).toEqual({
      name: "{{ item | basename }}",
      state: "stopped",
      enabled: false,
    });
    expect(String(task(play, stop).loop)).toContain(
      "signaling_units_before_migration.files",
    );

    // Stop, mark, migrate, install, unmark, start.
    expect(at(discover)).toBeLessThan(at(stop));
    expect(at(stop)).toBeLessThan(at(mark));
    expect(at(mark)).toBeLessThan(at(migrate));
    for (const install of [
      "Install the staged binary",
      "Install the staged signaling environment file",
      "Install the staged systemd unit files",
    ]) {
      expect(at(migrate), install).toBeLessThan(at(install));
      expect(at(install), install).toBeLessThan(at(unmark));
    }
    expect(at(unmark)).toBeLessThan(at("Restart signaling services"));
    // The migration block holds only the migration: its rescue speaks for it.
    expect(
      (task(play, "Apply Postgres migrations").block ?? []).map(
        ({ name }) => name,
      ),
    ).toEqual([migrate]);

    // Before the migration nothing writes the live binary, environment or
    // units, and nothing but the stop acts on a signaling service, by any
    // module: systemd, service, a command or shell naming systemctl, or a
    // handler flush.
    const live = [
      "{{ app.home }}/server/p2party-server",
      "{{ app.home }}/server/.env",
    ];
    for (const earlier of tasks.slice(0, at(migrate))) {
      for (const dest of [earlier.copy?.dest, earlier.template?.dest]) {
        if (dest === undefined) continue;
        expect(live, earlier.name).not.toContain(String(dest));
        expect(String(dest), earlier.name).not.toContain(
          "/etc/systemd/system/",
        );
      }
      expect(earlier.meta, earlier.name).toBeUndefined();
      expect(earlier.service, earlier.name).toBeUndefined();
      const command = [
        ...(earlier.command?.argv ?? []),
        typeof earlier.command === "string" ? earlier.command : "",
        earlier.shell ?? "",
      ].join(" ");
      if (earlier.name === "Record which installed workers currently serve")
        expect(earlier.command?.argv).toEqual([
          "systemctl",
          "is-active",
          "{{ item | basename }}",
        ]);
      else expect(command, earlier.name).not.toMatch(/systemctl|service\s/);
      if (earlier.systemd && earlier.name !== stop)
        expect(String(earlier.systemd.name ?? ""), earlier.name).not.toContain(
          "p2party-signaling",
        );
    }

    // A failed migration ends the play with the recovery, the service stopped,
    // the previous binary in place, Prisma's output in a root-only file and
    // the recovery recorded in the marker.
    const failed = task(play, "Apply Postgres migrations").rescue ?? [];
    const failedNames = failed.map(({ name }) => name);
    expect(failedNames).toEqual([
      "Write the failed migration's output for the operator",
      "Determine whether migration history permits the previous release",
      "Record in the marker that the migration failed",
      "Report the failed migration and how to recover",
    ]);
    expect(failed[0]!.copy).toMatchObject({
      dest: "{{ migration_log }}",
      owner: "root",
      group: "root",
      mode: "0600",
    });
    expect(failed[0]!.no_log).toBe(true);
    expect(String(failed[0]!.copy?.content)).toContain(
      "replace(database.password",
    );
    expect(failed[2]!.copy).toMatchObject({
      dest: "{{ migration_failure_marker }}",
      content: "{{ migration_recovery }}",
      mode: "0600",
    });
    expect(failed[3]!.fail?.msg).toBe("{{ migration_recovery }}");
    expect(task(play, migrate).no_log).toBe(true);
    const recovery = play.vars?.migration_recovery ?? "";
    for (const stated of [
      "previous binary is still in\nplace",
      "{{ migration_log }} (root only)",
      "migrate resolve --rolled-back <migration name>",
      "do not run initial-setup.yml",
      "is not supported",
    ])
      expect(recovery, stated).toContain(stated);
    const historyQuery =
      /SELECT migration_name FROM public\._prisma_migrations\s+WHERE finished_at IS NULL AND rolled_back_at IS NULL ORDER BY started_at;/;
    expect(recovery).toMatch(historyQuery);
    expect(deployReadme).toMatch(historyQuery);
    expect(play.vars?.migration_log).toBe(
      "/var/log/p2party-migration-failure.log",
    );

    // Only after the binary is in place are the units enabled and started.
    expect(task(play, "Restart signaling services").systemd).toMatchObject({
      state: "restarted",
      enabled: true,
    });
  });

  test("systemd validates the staged configuration and bounds all migration processes", () => {
    const play = playWithTask(deploy, "Apply migrations against Postgres");
    expect(play.vars?.release_staging).toBe("/var/lib/p2party-release-staging");
    const directory = task(play, "Ensure the release staging directory exists");
    expect(directory.file).toMatchObject({
      owner: "root",
      group: "{{ app.group }}",
      mode: "0710",
    });
    expect(task(play, "Stage the compiled binary").copy?.owner).toBe("root");
    const validate = task(
      play,
      "Validate the staged environment as the signaling worker",
    );
    const migrate = task(play, "Apply migrations against Postgres");
    for (const [unit, envFile] of [
      [validate, ".env"],
      [migrate, "migration.env"],
    ] as const) {
      const argv = unit.command?.argv ?? [];
      expect(argv[0]).toBe("/usr/bin/systemd-run");
      expect(argv).toContain("--uid={{ app.user }}");
      expect(argv).toContain("--gid={{ app.group }}");
      expect(argv).toContain(
        `--property=EnvironmentFile={{ release_staging }}/${envFile}`,
      );
      expect(argv).toContain("--wait");
      expect(argv).toContain("--pipe");
      expect(unit.environment).toBeUndefined();
    }
    expect(validate.command?.argv?.slice(-3)).toEqual([
      "--",
      "{{ release_staging }}/p2party-server",
      "--check-config",
    ]);
    expect(validate.command?.argv).toContain("--property=PrivateNetwork=yes");
    expect(validate.loop).toBe("{{ signaling_instance_ports }}");
    for (const name of [
      "Stage the signaling environment file",
      "Stage the private migration environment",
    ]) {
      const staged = task(play, name);
      expect(staged.template).toMatchObject({
        owner: "root",
        group: "root",
        mode: "0600",
      });
      expect(staged.diff).toBe(false);
    }
    for (const bound of [
      "RuntimeMaxSec=300s",
      "TimeoutStopSec=10s",
      "KillMode=control-group",
    ])
      expect(migrate.command?.argv).toContain(`--property=${bound}`);
    const migrationEnv = readAnsible("templates/migration.env.j2");
    expect(migrationEnv).toContain("CHECKPOINT_DISABLE=1");
    expect(migrationEnv).toContain(
      "DATABASE_URL={{ postgres_connection_url }}&options=",
    );
    expect(migrate.command?.argv).toContain("--no-env-file");
  });

  test("a reused build must identify its exact clean source revision", () => {
    const name = "Require a reused binary to come from this clean revision";
    const play = playWithTask(deploy, name);
    const gate = task(play, name);
    expect(gate.when).toBe("skip_build | default(false) | bool");
    expect(gate.assert).toMatchObject({
      that: [
        "build_record.commit | default('') == release_tree.stdout_lines[0]",
        "build_record.dirty | default(true) == false",
        "release_tree.stdout_lines | length == 1",
      ],
    });
    expect(deploy.indexOf("Refuse two different binaries")).toBeLessThan(
      deploy.indexOf("import_playbook: postgres-tls.yml"),
    );
  });

  test("an interrupted stop or install has a marker and its own recovery; running bytes are checked before health", () => {
    const play = playWithTask(deploy, "Apply migrations against Postgres");
    expect(
      task(play, "Quiesce all installed signaling workers").rescue?.[0]?.fail
        ?.msg,
    ).toContain("rerun deploy/deploy.sh");
    expect(
      task(play, "Install the migrated release").rescue?.[0]?.fail?.msg,
    ).toContain("rerun deploy/deploy.sh");
    const at = (name: string) => position(play, name);
    expect(at("Preserve a recovery marker before the first stop")).toBeLessThan(
      at("Stop and disable every signaling worker before migrating"),
    );
    expect(at("Restart signaling services")).toBeLessThan(
      at("Require the installed file to match the candidate"),
    );
    expect(
      at("Verify the executable of each running signaling worker"),
    ).toBeLessThan(at("Read health from every signaling instance"));
    expect(play.vars?.startup_budget).toContain("src/db/deadlines.json");
    // The schema check, then the door channel's LISTEN (door/service.ts).
    expect(deploy).toContain(
      "startup_budget.historyMs + startup_budget.listenMs",
    );
  });

  test("initial-setup refuses to start signaling services while a deploy is unfinished", () => {
    const deployPlay = playWithTask(
      deploy,
      "Apply migrations against Postgres",
    );
    const setupPlay = playWithTask(initialSetup, "Enable signaling services");
    expect(setupPlay.vars?.migration_failure_marker).toBe(
      deployPlay.vars?.migration_failure_marker,
    );
    const check = task(
      setupPlay,
      "Check for a deploy that left the binary and schema out of step",
    );
    expect(check.stat).toEqual({ path: "{{ migration_failure_marker }}" });
    const refuse = task(
      setupPlay,
      "Refuse to start signaling services after an interrupted deploy",
    );
    expect(refuse.when).toBe("migration_failure_marker_file.stat.exists");
    expect(refuse.fail?.msg).toContain(
      "{{ migration_failure_marker_text.content | b64decode }}",
    );
    const refusal = position(
      setupPlay,
      "Refuse to start signaling services after an interrupted deploy",
    );
    // Before anything enables, starts or restarts a signaling unit.
    for (const [index, later] of flatten(setupPlay.tasks).entries())
      if (
        later.systemd &&
        String(later.systemd.name ?? "").includes("p2party-signaling")
      )
        expect(index, later.name).toBeGreaterThan(refusal);
  });

  test("every provisioning path installs verified PostgreSQL TLS ahead of client cutover", () => {
    expect(productionVars).toContain("ssl_mode: verify-full");
    expect(productionVars).toContain(
      "sslrootcert={{ database.ssl_root_cert | urlencode }}",
    );
    expect(signalingEnvironment).toContain(
      "DATABASE_URL={{ postgres_connection_url }}",
    );
    expect(signalingEnvironment).toContain("TRUST_LOCAL_PROXY=true");
    expect(signalingEnvironment).toContain(
      "SIGNALING_HOST={{ domains.signaling }}",
    );
    for (const play of [deploy, initialSetup, installPostgres])
      expect(play).toContain("import_playbook: postgres-tls.yml");
    expect(postgresTls).toContain("subjectAltName=IP:{{ network.postgres }}");
    const serviceVars = readAnsible("group_vars/all/vars.yml");
    expect(serviceVars).toContain('range: "{{ private_network }}"');
    expect(serviceVars).toContain(
      "hostvars[groups['databases_production'][0]].ansible_host",
    );
    const cert = postgresTls.indexOf("Create a local database trust anchor");
    for (const guard of [
      "Verify the database network before changing PostgreSQL TLS",
      "Verify the database access subnet includes both endpoints",
    ]) {
      expect(postgresTls.indexOf(guard)).toBeGreaterThan(-1);
      expect(postgresTls.indexOf(guard)).toBeLessThan(cert);
    }
    expect(postgresTls).toContain("insertbefore: BOF");
    expect(postgresTls).toContain(
      "hostnossl all all {{ network.range }} reject",
    );
    expect(postgresTls).toContain(
      "hostssl all all {{ network.range }} scram-sha-256",
    );
    expect(installPostgres).not.toMatch(/^\s+host\s+all\s+all\s+10\.42/m);
    expect(postgresTls).toContain("-verify_ip");
    expect(postgresTls).toContain('src: "{{ database_tls_dir }}/ca.crt"');
    expect(postgresTls).not.toContain('src: "{{ database_tls_dir }}/ca.key"');
  });
  test("new hosts use the same verified PGDG installer as an explicit major upgrade", () => {
    const installer = readAnsible("files/install-postgresql.sh");
    const upgrade = readAnsible("files/upgrade-postgresql.sh");
    const maintenance = readAnsible("playbooks/upgrade-postgres.yml");
    const terraform = readFileSync(
      join(repoRoot, "deploy/terraform/p2party_postgres.tf"),
      "utf8",
    );
    expect(terraform).toContain("/ansible/files/install-postgresql.sh");
    expect(installPostgres).toContain(
      "../files/install-postgresql.sh provision",
    );
    expect(installer).toContain("major=19");
    expect(installer).toContain("https://apt.postgresql.org/pub/repos/apt");
    expect(installer).toContain("B97B0AFCAA1A47F044F244A07FCC7D46ACCC4CF8");
    expect(installer.indexOf("Existing PostgreSQL data")).toBeLessThan(
      installer.indexOf("apt-get install"),
    );
    expect(upgrade).toContain(
      "pg_upgradecluster --method=upgrade --start -v 19 17 main",
    );
    expect(upgrade).not.toMatch(/--(link|swap)|pg_dropcluster/);
    expect(upgrade.indexOf("no_clients\ninstall -d")).toBeLessThan(
      upgrade.indexOf("pg_upgradecluster --method=upgrade"),
    );
    expect(upgrade).toContain(
      'diff -u "$state/old.identity" "$state/rolled-back.identity"',
    );
    expect(upgrade).toContain(
      'cmp -s "$state/old.identity" "$state/pre-rollback.identity"',
    );
    expect(maintenance).toContain("PGSSLMODE: verify-full");
  });
  test("single-worker production is explicit and multi-worker is opt-in", () => {
    expect(productionVars).toContain("signaling_ports: [3001]");
    expect(deploy).toContain("| default([app_port])");
    expect(initialSetup).toContain("signaling_ports | default([app_port])");
    expect(deploy).not.toContain("processor_vcpus");
    expect(initialSetup).not.toContain("processor_vcpus");
  });

  test("Caddy narrows routing before restart and obsolete units retire after direct health", () => {
    const render = deploy.indexOf(
      "- name: Render the candidate Caddy configuration",
    );
    const validate = deploy.indexOf(
      "- name: Validate the candidate Caddy configuration",
    );
    const install = deploy.indexOf(
      "- name: Atomically install the validated Caddy configuration",
    );
    const reload = deploy.indexOf(
      "- name: Reload Caddy onto the desired signaling ports",
    );
    const restart = deploy.indexOf("- name: Restart signaling services");
    const directHealth = deploy.indexOf(
      "- name: Verify every signaling instance reports the expected build",
    );
    const retire = deploy.indexOf(
      "- name: Stop and disable obsolete signaling services",
    );
    const remove = deploy.indexOf(
      "- name: Remove obsolete signaling unit files",
    );
    const daemonReload = deploy.indexOf(
      "- name: Reload systemd after retiring obsolete signaling services",
    );
    const publicHealth = deploy.indexOf(
      "- name: Verify Caddy exposes only the expected signaling build",
    );

    expect(render).toBeGreaterThan(-1);
    expect(validate).toBeGreaterThan(render);
    expect(install).toBeGreaterThan(validate);
    expect(reload).toBeGreaterThan(install);
    expect(restart).toBeGreaterThan(reload);
    expect(directHealth).toBeGreaterThan(restart);
    expect(retire).toBeGreaterThan(directHealth);
    expect(remove).toBeGreaterThan(retire);
    expect(daemonReload).toBeGreaterThan(remove);
    expect(publicHealth).toBeGreaterThan(daemonReload);
    expect(
      deploy.slice(
        restart,
        deploy.indexOf("- name: Wait for signaling services to be healthy"),
      ),
    ).toContain("enabled: true");
  });

  test("public health is bound to a directly verified desired worker", () => {
    const play = playWithTask(
      deploy,
      "Verify Caddy exposes only the expected signaling build",
    );
    expect(
      task(play, "Verify Caddy exposes only the expected signaling build").vars,
    ).toEqual({
      public_health: "{{ public_signaling_health.stdout | from_json }}",
    });
    expect(deploy).toContain(
      "- public_health.serverId in signaling_server_ids",
    );
    // The reader verifies the certificate against the host's store and Bun's
    // own, and goes to the public name directly. One definition, shared with
    // staging (group_vars/all/vars.yml).
    expect((play.vars as Raw | undefined)?.read_json).toBeUndefined();
    expect(
      (Bun.YAML.parse(readAnsible("group_vars/all/vars.yml")) as Raw).read_json,
    ).toEqual({
      argv: ["{{ bun.install_dir }}/bin/bun", "--no-env-file", "run", "-"],
      stdin:
        "{{ lookup('ansible.builtin.file', playbook_dir ~ '/../files/read-json.mjs') }}",
      environment: {
        NODE_EXTRA_CA_CERTS: "/etc/ssl/certs/ca-certificates.crt",
        NO_PROXY: "*",
      },
    });
    expect(deploy).not.toContain("NODE_TLS_REJECT_UNAUTHORIZED");
    expect(readAnsible("files/read-json.mjs")).not.toMatch(
      /rejectUnauthorized|checkServerIdentity|\btls\s*:/,
    );
  });

  test("the legacy unnumbered cloud-init service is retired and never recreated", () => {
    const discovery = deploy.slice(
      deploy.indexOf("- name: Discover installed signaling unit files"),
      deploy.indexOf("- name: Resolve obsolete signaling unit files"),
    );

    expect(discovery).toContain('"p2party-signaling.service"');
    expect(discovery).toContain('"p2party-signaling-*.service"');
    expect(signalingCloudInit).not.toContain(
      "/etc/systemd/system/p2party-signaling.service",
    );
    expect(signalingCloudInit).not.toContain(
      "systemctl enable p2party-signaling",
    );
  });

  test("secret-bearing environment renders suppress diffs", () => {
    const deployEnvironment = deploy.slice(
      deploy.indexOf("- name: Stage the signaling environment file"),
      deploy.indexOf("- name: Stage the systemd unit files"),
    );
    const deployInstall = deploy.slice(
      deploy.indexOf("- name: Install the staged signaling environment file"),
      deploy.indexOf("- name: Install the staged systemd unit files"),
    );
    expect(deployInstall).toContain("diff: false");
    const setupEnvironment = initialSetup.slice(
      initialSetup.indexOf("- name: Deploy .env file"),
      initialSetup.indexOf(
        "# Dependencies, Prisma client, and migrations handled by deploy.yml",
      ),
    );

    expect(deployEnvironment).toContain("diff: false");
    expect(setupEnvironment).toContain("diff: false");
  });

  test("directly addressed dual-stack coturn does not apply a NAT mapping", () => {
    expect(turnserverConfig).not.toMatch(/^external-ip=/m);
    expect(turnserverConfig).not.toMatch(/^listening-ip=/m);
    expect(turnserverConfig).not.toMatch(/^relay-ip=/m);
    expect(setupCoturn).not.toContain("coturn_external_ipv4");
    expect(setupCoturn).not.toContain("coturn_external_ipv6");
    expect(setupCoturn).not.toContain("ifconfig.me");
  });

  test("the standalone coturn configuration accepts only STUN", () => {
    for (const config of [
      turnserverConfig,
      readFileSync(
        join(repoRoot, "deploy/terraform/templates/coturn_cloud_init.yaml.tpl"),
        "utf8",
      ),
    ]) {
      expect(config).toMatch(/^ *stun-only$/m);
      expect(config).not.toMatch(
        /^ *(?:static-auth-secret=|use-auth-secret$|no-stun$)/m,
      );
    }
  });

  test("the signaling service runs its workers from the host's size, with a private sibling directory", () => {
    const unit = readAnsible("templates/p2party-signaling.service.j2");
    const environment = readAnsible("templates/signaling.env.j2");
    const production = Bun.YAML.parse(
      readAnsible("group_vars/production/vars.yml"),
    ) as Record<string, unknown>;
    // One runtime directory per service, writable under ProtectSystem=strict,
    // open to the service's user alone; the workers find each other there.
    expect(unit).toContain(
      "RuntimeDirectory=p2party-signaling-{{ signaling_port }}\nRuntimeDirectoryMode=0700\nEnvironment=SIGNALING_SIBLING_DIR=%t/p2party-signaling-{{ signaling_port }}",
    );
    expect(unit).toContain(
      "LimitNOFILE={{ signaling_nofile | default(65536) | int }}",
    );
    expect(unit).toContain("KillMode=control-group");
    expect(environment).toContain(
      "SIGNALING_WORKERS={{ signaling_workers | default(1) | int }}",
    );
    expect(environment).toContain(
      "MAX_CONNECTIONS={{ signaling_max_connections | default(1700) | int }}",
    );
    // A CCX23 has 4 vCPUs: three workers leave one for TLS and the gateways,
    // and their sockets at the worst-case 1,824 KiB each fit the host.
    expect(production.signaling_workers).toBe(3);
    expect(production.signaling_max_connections).toBe(2000);
    expect((3 * 2000 * 1824) / 1024 / 1024).toBeLessThan(11.6);
    const database = production.database as { connection_limit: number };
    // Each worker: its pool, its door channel, and four for the ledger,
    // under PostgreSQL's 100 with the gateways' 12.
    expect(3 * (database.connection_limit + 1 + 4) + 12).toBeLessThan(100);
    // Every worker and host sharing the database derives door tags from one
    // secret, kept in the vault.
    expect(environment).toContain(
      "DOOR_TAG_SECRET={{ vault_door_tag_secret }}",
    );
  });

  test("no deployment file turns on a test hook", () => {
    // P2PARTY_TEST_HOOKS opens /test/doors and, with
    // P2PARTY_TEST_RELAY_WITHOUT_COTURN, a relay without coturn
    // (src/relay/role.ts): neither may reach a host.
    const listed = Bun.spawnSync(["git", "ls-files", "-z", "--", "deploy/"], {
      cwd: repoRoot,
      stdout: "pipe",
    });
    expect(listed.exitCode).toBe(0);
    const files = listed.stdout.toString().split("\0").filter(Boolean);
    expect(files.length).toBeGreaterThan(10);
    for (const file of files) {
      const text = readFileSync(join(repoRoot, file));
      for (const hook of [
        "P2PARTY_TEST_HOOKS",
        "P2PARTY_TEST_RELAY_WITHOUT_COTURN",
      ])
        expect(text.includes(hook), file).toBe(false);
    }
  });

  test("each worker has its own loopback port, and Caddy sends one source's sockets to one of them", () => {
    const environment = readAnsible("templates/signaling.env.j2");
    const production = Bun.YAML.parse(
      readAnsible("group_vars/production/vars.yml"),
    ) as Record<string, unknown>;
    expect(production.signaling_port_per_worker).toBe(true);
    expect(environment).toContain(
      "SIGNALING_PORT_PER_WORKER={{ 'true' if signaling_port_per_worker | default(false) | bool else 'false' }}",
    );
    expect(environment).toContain("SIGNALING_BIND_HOST=127.0.0.1");
    // The same worker ports wherever they are derived.
    const ports =
      "| product(range((signaling_workers | default(1) | int)\n                              if (signaling_port_per_worker | default(false) | bool)\n                              else 1))\n              | map('sum') | list) }}";
    expect(deploy).toContain(
      "signaling_upstream_ports: >-\n          {{ (signaling_instance_ports\n              " +
        ports,
    );
    expect(initialSetup).toContain(ports);
    expect(readAnsible("playbooks/rendezvous.yml")).toContain(
      "(signaling_ports | product(range((signaling_workers | default(1) | int) if (signaling_port_per_worker | default(false) | bool) else 1)) | map('sum') | list)",
    );
    // WebSockets hash on the client's aggregate (it contains the address
    // key; a carrier's /16 spreads over the workers), from the address Caddy
    // trusts; the rest go to the first worker.
    expect(caddyfile).toContain("map {client_ip} {p2party_source} {");
    expect(caddyfile).toContain(
      '~^(?:::ffff:)?(\\d+)\\.(\\d+)\\.(\\d+)\\.\\d+$ "v4:${1}.${2}.${3}"',
    );
    expect(caddyfile).toContain(
      '~^([0-9a-f]{1,4}):([0-9a-f]{1,4}):([0-9a-f]{1,4})(?::|$) "v6:${1}:${2}:${3}"',
    );
    // Only /ws reaches the hashed workers; any other upgrade or CONNECT is
    // refused at Caddy, also on the relay-grant path that sorts first.
    expect(caddyfile).toContain("\thandle /ws {\n");
    expect(caddyfile).toContain(
      '@stray_upgrade {\n\t\tnot path /ws\n\t\texpression `{http.request.header.Upgrade} != "" || {http.request.method} == "CONNECT"`\n\t}',
    );
    expect(
      caddyfile.match(
        /respond( @stray_upgrade)? "WebSocket upgrades are served on \/ws only" 426/g,
      )?.length,
    ).toBe(2);
    expect(caddyfile).toContain("lb_policy header X-P2party-Source");
    expect(caddyfile).toContain("header_up -X-P2party-Source");
    expect(caddyfile).toContain("header_up X-Real-IP {client_ip}");
    // Every worker answers health as its service before obsolete units retire.
    const workerHealth = deploy.indexOf(
      "- name: Read health from every worker of every signaling service",
    );
    expect(workerHealth).toBeGreaterThan(
      deploy.indexOf(
        "- name: Verify every signaling instance reports the expected build",
      ),
    );
    expect(workerHealth).toBeLessThan(
      deploy.indexOf("- name: Stop and disable obsolete signaling services"),
    );
    expect(deploy).toContain('loop: "{{ signaling_upstream_ports }}"');
    expect(deploy).toContain("- item.json.serverId in signaling_server_ids");
  });

  test("the metered role and the signed primary introduction publish the same configured lookup", () => {
    const owner = readAnsible("playbooks/hosted-relay.yml");
    const front = readAnsible("playbooks/rendezvous.yml");
    const lookup = "P2PARTY_LOOKUP_URLS={{ operator_lookup_urls }}";
    expect(owner).toContain("P2PARTY_ROLES=lookup,relay\n          " + lookup);
    expect(front).toContain(
      "{% if hosted_relay_enabled | default(false) | bool %}\n          " +
        lookup,
    );
    expect(readAnsible("templates/signaling.env.j2")).not.toContain(
      "P2PARTY_LOOKUP_URLS",
    );
    const plays = Bun.YAML.parse(owner) as {
      pre_tasks?: { "ansible.builtin.setup"?: unknown; tags?: string[] }[];
    }[];
    const facts = plays
      .flatMap((p) => p.pre_tasks ?? [])
      .find((t) => "ansible.builtin.setup" in t);
    for (const tag of ["prepare", "protect-egress", "activate"])
      expect(facts?.tags).toContain(tag);
  });

  test("the relay host counts grants per client: the proxy writes X-Real-IP, and only the signaling host is trusted to", () => {
    const proxied = readAnsible("templates/proxied-relay.caddy.j2");
    // Overwritten from the connection, never passed on from the client.
    expect(proxied).toContain("header_up X-Real-IP {client_ip}");
    expect(proxied).not.toContain("header_up -X-Real-IP");
    for (const header of ["X-Forwarded-For", "Forwarded"])
      expect(proxied).toContain(`header_up -${header}`);
    // Both sites that front the grant path use this one template.
    for (const file of [
      "templates/Caddyfile.j2",
      "templates/rendezvous.caddy.j2",
    ])
      expect(readAnsible(file)).toContain(
        "{% include 'proxied-relay.caddy.j2' %}",
      );
    // The relay host trusts the header only from the address the firewall
    // lets reach its issuer.
    const owner = readAnsible("playbooks/hosted-relay.yml");
    expect(owner).toContain("TRUSTED_PROXY_ADDRESSES={{ network.signaling }}");
    const rules = (Bun.YAML.parse(owner) as { tasks?: { loop?: unknown }[] }[])
      .flatMap((play) => play.tasks ?? [])
      .flatMap((task) => (Array.isArray(task.loop) ? task.loop : []));
    expect(rules).toContainEqual([
      "ufw",
      "insert",
      "1",
      "allow",
      "from",
      "{{ network.signaling }}",
      "to",
      "{{ network.coturn }}",
      "port",
      "{{ operator_relay_http_port }}",
      "proto",
      "tcp",
    ]);
    expect(readAnsible("templates/signaling.env.j2")).not.toContain(
      "TRUSTED_PROXY_ADDRESSES",
    );
  });

  test("the signaling workers ask the relay host's issuer for door grants, with the hosted relay only", () => {
    const environment = readAnsible("templates/signaling.env.j2");
    const relayBlock = environment.slice(
      environment.indexOf("{% if hosted_relay_enabled"),
      environment.indexOf("{% endif %}"),
    );
    // The address and port the relay host binds, which its firewall opens to
    // the signaling host.
    expect(relayBlock).toContain(
      "P2PARTY_RELAY_ISSUER=http://{{ network.coturn }}:{{ operator_relay_http_port }}",
    );
    expect(relayBlock).toContain(
      "P2PARTY_ORIGIN=https://{{ domains.signaling }}",
    );
    const owner = readAnsible("playbooks/hosted-relay.yml");
    expect(owner).toContain("SIGNALING_BIND_HOST={{ network.coturn }}");
    expect(owner).toContain("PORT={{ operator_relay_http_port }}");
    expect(owner).toContain("P2PARTY_ORIGIN=https://{{ domains.signaling }}");
  });

  test("every process that signs a relay into a descriptor publishes the relay host's addresses, read from its facts", () => {
    const line =
      "P2PARTY_RELAY_ADDRESSES={{ operator_relay_addresses | join(',') }}";
    const include = "/../tasks/relay-addresses.yml";
    const environment = readAnsible("templates/signaling.env.j2");
    expect(
      environment.slice(
        environment.indexOf("{% if hosted_relay_enabled"),
        environment.indexOf("{% endif %}"),
      ),
    ).toContain(line);
    // Each env that advertises the relay, after the addresses are read.
    for (const [playbook, advertised] of [
      ["playbooks/deploy.yml", "templates/signaling.env.j2"],
      ["playbooks/initial-setup.yml", "templates/signaling.env.j2"],
      ["playbooks/rendezvous.yml", "P2PARTY_PROXY_RELAY_URLS="],
      ["playbooks/hosted-relay.yml", "COTURN_URLS="],
    ] as const) {
      const text = readAnsible(playbook);
      expect(text.indexOf(include)).toBeGreaterThan(0);
      expect(text.indexOf(include)).toBeLessThan(text.indexOf(advertised));
      if (!advertised.startsWith("templates/")) expect(text).toContain(line);
    }
    const addresses = readAnsible("tasks/relay-addresses.yml");
    // From the relay host's facts, the relay address its allocations use
    // first; no secret.
    const facts = addresses.replace(/\s+/g, " ");
    expect(facts).toContain(
      "[relay.hosted_relay_public_ip | default(relay.ansible_facts.default_ipv4.address)]",
    );
    expect(facts).toContain("relay.ansible_facts.default_ipv6.address");
    expect(addresses).toContain("delegate_facts: true");
    expect(addresses).not.toContain("vault");
  });

  test("the signaling service signs with the introduction workers' operator key, copied beside its own", () => {
    const vars = Bun.YAML.parse(productionVars) as Record<string, string>;
    // The introduction workers' key: their state directory's.
    expect(vars.operator_key_source).toBe(
      "/var/lib/p2party-introduce/operator-ed25519.pem",
    );
    expect(readAnsible("templates/p2party-server@.service.j2")).toContain(
      "StateDirectory=p2party-introduce\n",
    );
    const front = readAnsible("playbooks/rendezvous.yml");
    expect(front).toContain("store_state_root: /var/lib/p2party-introduce\n");
    expect(front).toContain("P2PARTY_STATE_DIR={{ store_state_root }}");
    // The copy sits beside the service's own key and never replaces it.
    const copy = vars.signaling_operator_key_file!;
    expect(copy.startsWith("{{ app.home }}/server/operator/")).toBe(true);
    expect(copy.endsWith("/operator-ed25519.pem")).toBe(false);
    const environment = readAnsible("templates/signaling.env.j2");
    const relayBlock = environment.slice(
      environment.indexOf("{% if hosted_relay_enabled"),
      environment.indexOf("{% endif %}"),
    );
    expect(relayBlock).toContain(
      "P2PARTY_OPERATOR_KEY_FILE={{ signaling_operator_key_file | default('') }}\n",
    );
    expect(relayBlock).toContain(
      "P2PARTY_STATE_DIR={{ app.home }}/server/operator\n",
    );
    // One task copies it: required to exist, never created, private.
    const tasks = Bun.YAML.parse(
      readAnsible("tasks/operator-key.yml"),
    ) as PlaybookTask[];
    const names = tasks.map((t) => t.name);
    const required = names.indexOf(
      "Require the operator key before a service is pointed at it",
    );
    const copied = tasks.find(
      (t) => t.name === "Give the service its own copy of the operator key",
    )!;
    expect(required).toBeGreaterThanOrEqual(0);
    expect(required).toBeLessThan(tasks.indexOf(copied));
    expect((copied as unknown as Raw)["ansible.builtin.copy"]).toEqual({
      src: "{{ operator_key_source }}",
      dest: "{{ operator_key_file }}",
      remote_src: true,
      owner: "{{ operator_key_owner }}",
      group: "{{ operator_key_group }}",
      mode: "0600",
    });
    expect([copied.diff, copied.no_log]).toEqual([false, true]);
    expect(readAnsible("tasks/operator-key.yml")).not.toMatch(
      /genpkey|generate|openssl/,
    );
    // Both playbooks that write the environment copy the key first.
    for (const [playbook, written] of [
      [deploy, "Stage the signaling environment file"],
      [initialSetup, "Deploy .env file"],
    ] as const) {
      const name =
        "Give the signaling service a copy of the operator's one key";
      const play = playWithTask(playbook, name);
      const include = task(play, name) as PlaybookTask & {
        include_tasks?: string;
      };
      expect(include.include_tasks).toBe(
        "{{ playbook_dir }}/../tasks/operator-key.yml",
      );
      expect(include.vars).toEqual({
        operator_key_file: "{{ signaling_operator_key_file }}",
        operator_key_owner: "{{ app.user }}",
        operator_key_group: "{{ app.group }}",
      });
      expect(position(play, name)).toBeLessThan(position(play, written));
    }
  });

  test("coturn keeps no log file of usernames and client addresses", () => {
    expect(turnserverConfig).toMatch(/^log-file=\/dev\/null$/m);
    expect(turnserverConfig).toMatch(/^no-stdout-log$/m);
    expect(turnserverConfig).toMatch(/^simple-log$/m);
    for (const option of ["syslog", "verbose", "Verbose", "log-binding"])
      expect(turnserverConfig).not.toMatch(new RegExp(`^${option}$`, "m"));
    expect(turnserverConfig).not.toContain("/var/log/turnserver");
    // Hosts provisioned before keep their rotated files until removed.
    const removal = setupCoturn.slice(
      setupCoturn.indexOf(
        "- name: Remove the coturn file log and its rotation",
      ),
    );
    expect(removal).toContain("/var/log/turnserver");
    expect(removal).toContain("/etc/logrotate.d/coturn");
    expect(removal).toContain("state: absent");
    expect(setupCoturn).not.toContain("rotate 14");
  });

  test("the introduction sites enable no request access log", () => {
    const sites = readFileSync(
      join(repoRoot, "deploy/ansible/templates/rendezvous.caddy.j2"),
      "utf8",
    );
    expect(sites).toContain("rendezvous_public.stores");
    expect(sites).not.toMatch(/^\s*log(?:\s|$)/m);
  });

  test("Caddy's default logger records no request URI, headers or raw client IP", () => {
    // Upstream failures are logged by Caddy's default logger, not the site's
    // access log, with the request including the ?publickey= query.
    const globalBlock = caddyfile.slice(
      caddyfile.indexOf("\n{\n"),
      caddyfile.indexOf("{{ domains.signaling }} {"),
    );
    expect(globalBlock).toContain("log default {");
    for (const filter of [
      "request>uri delete",
      "request>headers delete",
      "request>client_ip delete",
      "request>remote_ip ip_mask {",
    ])
      expect(globalBlock).toContain(filter);
  });

  test("journald keeps at most seven days on the signaling host", () => {
    expect(journaldRetention()).toMatch(/^\[Journal\]$/m);
    expect(journaldRetention()).toMatch(/^MaxRetentionSec=7day$/m);
    // journald vacuums archived files only; the active file is archived at
    // least daily, so an entry is gone within about eight days.
    expect(journaldRetention()).toMatch(/^MaxFileSec=1day$/m);
    // Both paths that provision the signaling host install it and restart
    // journald, which reads its configuration only at start.
    for (const [name, source] of [
      ["deploy.yml", deploy],
      ["initial-setup.yml", initialSetup],
    ] as const) {
      const play = playWithTask(
        source,
        "Keep the journal for at most seven days",
      );
      const install = task(play, "Keep the journal for at most seven days");
      expect(install.template, name).toEqual({
        src: "{{ playbook_dir }}/../templates/journald-retention.conf.j2",
        dest: "/etc/systemd/journald.conf.d/p2party-retention.conf",
        owner: "root",
        group: "root",
        mode: "0644",
      });
      expect(install.notify, name).toBe("Restart journald");
      const handler = (play.handlers ?? []).find(
        (h) => h.name === "Restart journald",
      );
      expect(handler?.systemd, name).toEqual({
        name: "systemd-journald",
        state: "restarted",
      });
      const directory = task(
        play,
        "Ensure the journald drop-in directory exists",
      );
      expect(flatten(play.tasks).indexOf(directory), name).toBeGreaterThan(-1);
      expect(flatten(play.tasks).indexOf(directory), name).toBeLessThan(
        flatten(play.tasks).indexOf(install),
      );
    }
  });

  test("a Caddyfile that fails validation never replaces the running one", () => {
    // deploy.yml renders a candidate, validates it, then moves it into place
    // (ordering pinned above); initial-setup.yml validates in the template task.
    const play = playWithTask(initialSetup, "Deploy Caddyfile");
    expect(task(play, "Deploy Caddyfile").template?.validate).toBe(
      "caddy validate --config %s --adapter caddyfile",
    );
    expect(deploy).toContain("- /etc/caddy/Caddyfile.p2party-candidate");
  });

  test("the website can read signaling health at its exact public path", () => {
    const origins = caddyfile
      .split("\n")
      .filter((line) => /access-control-allow-origin/iu.test(line));
    expect(origins.map((line) => line.trim())).toEqual([
      'header /health Access-Control-Allow-Origin "https://{{ domains.main }}"',
    ]);
  });

  test("a coturn configuration that fails validation never replaces the running one", () => {
    const play = playWithTask(
      setupCoturn,
      "Validate the candidate coturn configuration",
    );
    const order = [
      "Read the effective coturn unit",
      "Read /etc/default/coturn",
      "Refuse coturn command-line flags that override turnserver.conf",
      "Render the candidate coturn configuration",
      "Read the candidate coturn configuration",
      "Validate the candidate coturn configuration",
      "Install the validated coturn configuration",
      "Remove the coturn configuration candidate",
    ].map((name) => position(play, name));
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    // Only the install step writes the live file, and only it restarts coturn.
    const writers = flatten(play.tasks).filter(
      (t) =>
        t.template?.dest === "/etc/turnserver.conf" ||
        t.copy?.dest === "/etc/turnserver.conf",
    );
    expect(writers.map((t) => t.name)).toEqual([
      "Install the validated coturn configuration",
    ]);
    expect(writers[0]!.notify).toBe("Restart Coturn");
    // The candidate is a managed service config: no diff, no logged contents.
    expect(task(play, "Render the candidate coturn configuration").diff).toBe(
      false,
    );
    expect(writers[0]!.diff).toBe(false);
    expect(task(play, "Read the candidate coturn configuration").no_log).toBe(
      true,
    );
    const checks = (
      task(play, "Validate the candidate coturn configuration").assert as {
        that: string[];
      }
    ).that.join("\n");
    for (const required of [
      "[{][{]|[{]%",
      "^stun-only$",
      "^log-file=/dev/null$",
    ])
      expect(checks).toContain(required);
    // The candidate is a managed service config: it is removed whatever happens.
    const flow = task(play, "Validate and install the coturn configuration");
    expect(flow.block?.map((t) => t.name)).toContain(
      "Validate the candidate coturn configuration",
    );
    expect(flow.always?.map((t) => t.name)).toEqual([
      "Remove the coturn configuration candidate",
    ]);
    expect(flow.always?.[0]?.file).toEqual({
      path: "/etc/turnserver.conf.p2party-candidate",
      state: "absent",
    });
  });

  test("a coturn unit or default that overrides the logging is refused", () => {
    const play = playWithTask(
      setupCoturn,
      "Refuse coturn command-line flags that override turnserver.conf",
    );
    expect(task(play, "Read the effective coturn unit").command?.argv).toEqual([
      "systemctl",
      "show",
      "coturn.service",
      "--property=ExecStart",
      "--property=Environment",
    ]);
    expect(task(play, "Read /etc/default/coturn").slurp).toEqual({
      src: "/etc/default/coturn",
    });
    const refuse = task(
      play,
      "Refuse coturn command-line flags that override turnserver.conf",
    );
    expect(refuse.vars?.coturn_command_text).toContain(
      "coturn_unit.stdout_lines",
    );
    expect(refuse.vars?.coturn_command_text).toContain(
      "reject('match', '^\\s*(#|$)')",
    );
    expect(String((refuse.assert as { fail_msg: string }).fail_msg)).toContain(
      "coturn_override",
    );
    expect(
      position(
        play,
        "Refuse coturn command-line flags that override turnserver.conf",
      ),
    ).toBeLessThan(position(play, "Stop coturn for certbot standalone"));
    const pattern = String(refuse.vars?.coturn_override_pattern).replaceAll(
      "(?P<",
      "(?<",
    );
    const refused = (text: string) => new RegExp(pattern, "m").test(text);
    for (const accepted of [
      "ExecStart=/usr/bin/turnserver -c /etc/turnserver.conf --pidfile=",
      "TURNSERVER_ENABLED=1",
      'DAEMON_ARGS="-c /etc/turnserver.conf -o"',
      "ExecStart=/usr/bin/turnserver -c=/etc/turnserver.conf --no-stdout-log",
    ])
      expect(refused(accepted), accepted).toBe(false);
    for (const overriding of [
      "ExecStart=/usr/bin/turnserver -c /etc/turnserver.conf --log-file=/var/log/turn.log",
      "ExecStart=/usr/bin/turnserver -c /etc/turnserver.conf -l /var/log/turn.log",
      'DAEMON_ARGS="-c /etc/turnserver.conf --syslog"',
      "ExecStart=/usr/bin/turnserver -n --listening-port=3478",
      "ExecStart=/usr/bin/turnserver -c /etc/coturn/other.conf",
      "EXTRA_OPTIONS='--log-file /tmp/t.log'",
      // A unit line and a defaults line as the playbook joins them.
      "ExecStart=/usr/bin/turnserver -c /etc/turnserver.conf --syslog TURNSERVER_ENABLED=1",
    ])
      expect(refused(overriding), overriding).toBe(true);
    expect(
      String(refuse.assert && (refuse.assert as { fail_msg: string }).fail_msg),
    ).toContain("Remove it from the service environment");
  });

  test("Caddy's log files belong to caddy before and after caddy validate", () => {
    // caddy validate opens (and creates) every log file the Caddyfile names.
    const named = [...caddyfile.matchAll(/^\s*output file (.+?) \{$/gm)].map(
      ([, path]) => path!,
    );
    expect(named).toEqual(["/var/log/caddy/{{ domains.signaling }}.log"]);
    for (const [name, source, validation] of [
      ["deploy.yml", deploy, "Validate the candidate Caddy configuration"],
      ["initial-setup.yml", initialSetup, "Deploy Caddyfile"],
    ] as const) {
      const play = playWithTask(source, validation);
      const directory = task(
        play,
        "Ensure Caddy's log directory belongs to caddy",
      );
      expect(directory.file, name).toEqual({
        path: "/var/log/caddy",
        state: "directory",
        owner: "caddy",
        group: "caddy",
        mode: "0755",
      });
      for (const ownership of [
        "Ensure Caddy's log files exist and belong to caddy",
        "Keep Caddy's log files owned by caddy after validation",
      ]) {
        const files = task(play, ownership);
        expect(files.loop, `${name}: ${ownership}`).toEqual(named);
        expect(files.file, `${name}: ${ownership}`).toMatchObject({
          path: "{{ item }}",
          state: "touch",
          owner: "caddy",
          group: "caddy",
          modification_time: "preserve",
          access_time: "preserve",
        });
      }
      const at = (task: string) => position(play, task);
      expect(at("Ensure Caddy's log directory belongs to caddy")).toBeLessThan(
        at(validation),
      );
      expect(
        at("Ensure Caddy's log files exist and belong to caddy"),
      ).toBeLessThan(at(validation));
      expect(
        at("Keep Caddy's log files owned by caddy after validation"),
      ).toBeGreaterThan(at(validation));
    }
    // deploy.yml re-asserts ownership before the validated file goes live.
    const deployPlay = playWithTask(
      deploy,
      "Validate the candidate Caddy configuration",
    );
    expect(
      position(
        deployPlay,
        "Keep Caddy's log files owned by caddy after validation",
      ),
    ).toBeLessThan(
      position(deployPlay, "Reload Caddy onto the desired signaling ports"),
    );
  });

  test("deployed migrations use the audited lockfile and the server's schema/config", () => {
    const copyLock = deploy.indexOf(
      "- name: Copy the audited package manifest and frozen dependency lock",
    );
    const installTooling = deploy.indexOf(
      "- name: Install exactly the audited migration dependencies",
    );
    const copySchema = deploy.indexOf("- name: Copy the schema");
    const migrate = deploy.indexOf("- name: Apply migrations against Postgres");
    expect(copyLock).toBeGreaterThan(-1);
    expect(installTooling).toBeGreaterThan(copyLock);
    expect(copySchema).toBeGreaterThan(installTooling);
    expect(migrate).toBeGreaterThan(copySchema);
    expect(deploy).toContain("loop: [package.json, bun.lock]");
    expect(deploy).toContain("- --frozen-lockfile");
    expect(deploy).toContain(
      '"{{ migration_tooling }}/node_modules/prisma/build/index.js"',
    );
    expect(deploy.slice(migrate)).toContain(
      "--property=WorkingDirectory={{ app.home }}/server",
    );
    expect(deploy).not.toContain("bunx prisma@");
    expect(deploy).toContain('dest: "{{ app.home }}/server/prisma.config.ts"');
    expect(deploy).toContain(
      'dest: "{{ app.home }}/server/prisma/schema.prisma"',
    );
  });

  test("prisma.config.ts is loadable on a host that has no node_modules", () => {
    // The host carries one compiled binary and no node_modules; the playbook
    // runs the CLI from an isolated migration-tooling/node_modules tree. A value
    // import inside the server-root config is resolved
    // from this file's directory upwards and never reaches that tree, so it
    // fails with "Cannot find module 'prisma/config'" and no migration runs.
    // Type-only imports are erased before the loader ever sees them.
    // Read the code, not the comment that explains it: the comment has to
    // name both `defineConfig` and the import it warns against.
    const code = prismaConfig
      .replace(/\/\*[\s\S]*?\*\//gu, "")
      .split("\n")
      .filter((line) => !/^\s*\/\//u.test(line))
      .join("\n");

    const valueImports = code
      .split("\n")
      .filter(
        (line) =>
          /^\s*import\s/u.test(line) && !/^\s*import\s+type\s/u.test(line),
      );
    expect(valueImports).toEqual([]);
    expect(code).not.toMatch(/\brequire\s*\(/u);
    // Nothing is lost by not calling it: the loader's parseDefaultExport()
    // tries the plain PrismaConfig shape first and applies defineConfig itself.
    expect(code).not.toMatch(/\bdefineConfig\s*\(/u);
    expect(code).toContain("satisfies PrismaConfig");

    // The file is only consulted if the playbook still ships it beside the
    // schema; without it the Prisma 7 CLI has no datasource at all.
    expect(deploy).toContain('dest: "{{ app.home }}/server/prisma.config.ts"');
  });
});

/** package.json's Bun pin, the one place the version is written. */
const bunPin = (() => {
  const { packageManager } = JSON.parse(
    readFileSync(join(repoRoot, "package.json"), "utf8"),
  ) as { packageManager: string };
  const match = /^bun@(\d+\.\d+\.\d+)$/.exec(packageManager);
  if (!match)
    throw new Error(`packageManager is not bun@x.y.z: ${packageManager}`);
  return match[1]!;
})();
const ansibleDir = join(repoRoot, "deploy", "ansible");
const playbooksDir = join(ansibleDir, "playbooks");
const readAnsible = (path: string) =>
  readFileSync(join(ansibleDir, path), "utf8");

/**
 * Tracked files under deploy/ansible/<prefix> with one of the given endings
 * (YAML by default), relative to deploy/ansible, from `git ls-files`. No test
 * lists a directory under deploy/: an ignored vault, inventory or state file
 * sits beside the tracked files in a working tree and must never be read.
 * Fails when git is unavailable.
 */
const trackedAnsible = (
  prefix: string,
  endings: string[] = [".yml", ".yaml"],
): string[] => {
  const child = Bun.spawnSync(
    ["git", "ls-files", "-z", "--", `deploy/ansible/${prefix}`],
    { cwd: repoRoot, stdout: "pipe", stderr: "pipe" },
  );
  if (child.exitCode !== 0)
    throw new Error(
      `git ls-files failed; these tests need a git work tree: ${child.stderr.toString()}`,
    );
  const files = child.stdout
    .toString()
    .split("\0")
    .filter((f) => endings.some((ending) => f.endsWith(ending)))
    .map((f) => f.slice("deploy/ansible/".length));
  if (files.length === 0)
    throw new Error(
      `git ls-files lists no ${endings.join(" or ")} file under deploy/ansible/${prefix}`,
    );
  return files;
};
const localPreflight = () => readAnsible("playbooks/local-preflight.yml");
const pinnedBunTasks = () => readAnsible("tasks/install-pinned-bun.yml");
const allVars = Bun.YAML.parse(readAnsible("group_vars/all/vars.yml")) as {
  ansible_core_tested: string;
  caddy_version: string;
  tls_require_post_quantum_key_exchange: unknown;
  bun: {
    version: string;
    release_sha512: Record<string, Record<string, string>>;
  };
};
const deployReadme = readFileSync(
  join(repoRoot, "deploy", "README.md"),
  "utf8",
);

interface PreflightPlay {
  hosts: string;
  connection?: string;
  gather_facts: boolean;
  become: boolean;
  any_errors_fatal: boolean;
  tags: string[];
  vars: Record<string, unknown>;
  tasks: (PlaybookTask & {
    delegate_to?: string;
    run_once?: boolean;
  })[];
}

const preflightPlay = () => {
  const plays = Bun.YAML.parse(localPreflight()) as PreflightPlay[];
  expect(plays.length).toBe(1);
  return plays[0]!;
};

const preflightTask = (name: string) => {
  const found = flatten(preflightPlay().tasks).find((t) => t.name === name);
  if (!found) throw new Error(`no pre-flight task named ${name}`);
  return found;
};

/** deploy.yml's entries: imported playbooks and plays, in order. */
const deployEntries = () =>
  Bun.YAML.parse(deploy) as {
    name: string;
    import_playbook?: string;
    hosts?: string;
    gather_facts?: boolean;
    become?: boolean;
    any_errors_fatal?: boolean;
    vars?: Record<string, unknown>;
    tasks?: PlaybookTask[];
  }[];

type Raw = Record<string, unknown>;

/**
 * Tasks that, as root on a host, run a program or hand one an argument that
 * lies under the app account's home, the staging directory or anything else
 * the worker account can write. Every task of the given plays, blocks,
 * rescues, always sections and handlers, with imported task files expanded.
 * A remote task runs as root unless it, its block or its play clears
 * ansible_become (the inventory's ansible_become outranks the `become`
 * keyword) or names a non-root become_user; a templated become_user other
 * than app.user counts as root. A task delegated to localhost runs here.
 */
const rootExecutions = (files: { file: string; plays: Raw[] }[]): string[] => {
  const RUNS =
    /^(ansible\.(builtin|legacy)\.)?(command|shell|raw|script|expect)$/;
  const WORKER_WRITABLE =
    /app\.home|bun\.install_dir|release_staging|release-staging|migration_tooling|migration-tooling|server\/p2party-server|binary_name|\/home\/|~[\w/]/;
  const nonRoot = (user: unknown) =>
    user === "{{ app.user }}" ||
    (typeof user === "string" && !user.includes("{{") && user !== "root");
  const offenders: string[] = [];
  type Scope = { user?: unknown; local: boolean; noBecome: boolean };
  const visit = (tasks: Raw[], inherited: Scope, where: string) => {
    for (const t of tasks ?? []) {
      const vars = (t.vars ?? {}) as Raw;
      const scope: Scope = {
        user: t.become_user ?? inherited.user,
        local: inherited.local || t.delegate_to === "localhost",
        noBecome: inherited.noBecome || vars.ansible_become === false,
      };
      for (const nested of ["block", "rescue", "always"])
        if (Array.isArray(t[nested])) visit(t[nested] as Raw[], scope, where);
      for (const key of [
        "import_tasks",
        "include_tasks",
        "ansible.builtin.import_tasks",
        "ansible.builtin.include_tasks",
      ]) {
        const path = t[key];
        if (typeof path !== "string") continue;
        const file = path.replace("{{ playbook_dir }}/../", "");
        visit(Bun.YAML.parse(readAnsible(file)) as Raw[], scope, file);
      }
      const asRoot = !scope.local && !scope.noBecome && !nonRoot(scope.user);
      if (!asRoot) continue;
      for (const [key, args] of Object.entries(t)) {
        // The program, its arguments and its directory, in any position, and
        // any module's `validate` command.
        // systemd-run drops the user and group before executing the payload.
        // Only recognize these precise manager options; an unexpected option
        // or a shell around the command still receives the ordinary check.
        if (
          /^(ansible\.(builtin|legacy)\.)?command$/.test(key) &&
          args &&
          typeof args === "object" &&
          "argv" in args &&
          Array.isArray(args.argv)
        ) {
          const argv = args.argv as string[];
          const delimiter = argv.indexOf("--");
          const options = argv.slice(1, delimiter);
          if (
            argv[0] === "/usr/bin/systemd-run" &&
            delimiter > 1 &&
            // The service account, or the staging server's (staging.yml).
            ((options.includes("--uid={{ app.user }}") &&
              options.includes("--gid={{ app.group }}")) ||
              (options.includes("--uid={{ staging.user }}") &&
                options.includes("--gid={{ staging.user }}"))) &&
            options.every(
              (option) =>
                [
                  "--quiet",
                  "--wait",
                  "--pipe",
                  "--collect",
                  "--uid={{ app.user }}",
                  "--gid={{ app.group }}",
                  "--property=EnvironmentFile={{ release_staging }}/.env",
                  "--property=EnvironmentFile={{ release_staging }}/migration.env",
                  "--property=WorkingDirectory={{ app.home }}/server",
                  "--uid={{ staging.user }}",
                  "--gid={{ staging.user }}",
                  "--property=EnvironmentFile={{ staging.config_dir }}/staging.env",
                  "--property=EnvironmentFile={{ staging.config_dir }}/migration.env",
                  "--property=WorkingDirectory={{ staging.release_root }}",
                  "--setenv=PORT={{ staging.port }}",
                  "--property=PrivateNetwork=yes",
                  "--property=NoNewPrivileges=yes",
                  "--property=ProtectSystem=strict",
                  "--property=KillMode=control-group",
                  "--setenv=PORT={{ item }}",
                  "--setenv=PATH={{ bun.install_dir }}/bin:/usr/local/bin:/usr/bin:/bin",
                ].includes(option) ||
                /^--property=(RuntimeMaxSec|TimeoutStopSec)=[1-9][0-9]*s$/.test(
                  option,
                ),
            )
          )
            continue;
        }
        const runs = RUNS.test(key)
          ? JSON.stringify(args)
          : typeof args === "object" && args !== null && "validate" in args
            ? String((args as Raw).validate)
            : "";
        if (WORKER_WRITABLE.test(runs)) {
          offenders.push(`${where}: ${String(t.name)}`);
          break;
        }
      }
    }
  };
  for (const { file, plays } of files)
    for (const play of plays) {
      const scope: Scope = {
        user: play.become_user,
        local: play.hosts === "localhost",
        noBecome: ((play.vars ?? {}) as Raw).ansible_become === false,
      };
      for (const section of ["pre_tasks", "tasks", "post_tasks", "handlers"])
        visit((play[section] ?? []) as Raw[], scope, file);
    }
  return offenders;
};

describe("toolchain pins", () => {
  test("the playbook reads the pin from package.json", () => {
    // One source: group_vars/all/vars.yml derives bun.version from
    // packageManager; no Ansible file writes the number itself.
    expect(allVars.bun.version).toContain(
      "lookup('ansible.builtin.file', playbook_dir ~ '/../../../package.json')",
    );
    expect(allVars.bun.version).toContain(
      ".packageManager | regex_replace('^bun@', '')",
    );
    // Tracked Ansible files only, from git: the ignored vault and the real
    // inventory sit beside them in a working tree and must never be read.
    const ansibleYaml = trackedAnsible("");
    for (const file of ansibleYaml)
      expect(
        file === "group_vars/all/vars.yml"
          ? // The one exception: the version keys its recorded hashes.
            readAnsible(file).replace(`"${bunPin}":`, "")
          : readAnsible(file),
        file,
      ).not.toContain(bunPin);
  });

  test("the build refuses a Bun other than the pinned one", () => {
    const play = preflightPlay();
    expect(localPreflight()).toContain(
      '"{{ playbook_dir }}/../group_vars/all/vars.yml"',
    );
    expect(preflightTask("Find the Bun on PATH").shell).toBe(
      "command -v bun && bun --version",
    );
    expect(
      (
        preflightTask("Require the Bun package.json pins").assert as {
          that: string[];
        }
      ).that,
    ).toContain("(local_bun.stdout_lines | last | default('')) == bun.version");
    expect(play.any_errors_fatal).toBe(true);
    // deploy.yml runs the pre-flight first, so before the build.
    const entries = deployEntries();
    expect(entries[0]!.import_playbook).toBe("local-preflight.yml");
    const builds = entries.flatMap((p, i) =>
      flatten(p.tasks ?? [])
        .filter((t) => String(t.shell ?? "").includes("build_command"))
        .map(() => i),
    );
    expect(builds).toEqual([1]);
    expect(
      Bun.YAML.parse(readAnsible("group_vars/all/vars.yml")),
    ).toMatchObject({
      build_command: "bun install --frozen-lockfile && bun run build:linux",
    });
  });

  test("the pre-flight runs under a limit that excludes localhost", () => {
    const play = preflightPlay();
    // Every host of the run plus localhost: a --limit that leaves localhost
    // out still matches the play. Its work runs once, on localhost.
    expect(play.hosts).toBe("all:localhost");
    expect(play.connection).toBeUndefined();
    expect(play.gather_facts).toBe(false);
    expect(play.tags).toContain("always");
    expect(play.vars.ansible_become).toBe(false);
    expect(play.tasks.length).toBe(1);
    const [only] = play.tasks;
    expect(only!.run_once).toBe(true);
    expect(only!.delegate_to).toBe("localhost");
    expect(only!.block!.map((t) => t.name)).toEqual([
      "Require the ansible-core these playbooks were tested with",
      "Find the Bun on PATH",
      "Require the Bun package.json pins",
    ]);
    for (const t of flatten(only!.block!))
      expect(
        (t as { delegate_to?: string }).delegate_to ?? "localhost",
        t.name,
      ).toBe("localhost");
  });

  test("a later patch release of ansible-core is accepted and the next minor is refused", () => {
    expect(allVars.ansible_core_tested).toMatch(/^\d+\.\d+\.\d+$/);
    expect(preflightPlay().vars.ansible_core_below).toBe(
      "{{ ansible_core_tested.split('.')[0] }}.{{ (ansible_core_tested.split('.')[1] | int) + 1 }}",
    );
    expect(
      (
        preflightTask(
          "Require the ansible-core these playbooks were tested with",
        ).assert as { that: string[] }
      ).that,
    ).toEqual([
      "ansible_version.full is version(ansible_core_tested, '>=')",
      "ansible_version.full is version(ansible_core_below, '<')",
    ]);
  });

  test("the host's Bun is checked before the service is stopped", () => {
    const contents = pinnedBunTasks();
    expect(contents).toContain(
      'checksum: "sha512:{{ bun.release_sha512[bun.version][bun_release_arch] }}"',
    );
    expect(contents).toContain("owner: root");
    expect(contents).toContain("installed_bun.stdout | trim");
    for (const play of [deploy, readAnsible("playbooks/initial-setup.yml")])
      expect(play).toContain("tasks/install-pinned-bun.yml");
    expect(deploy.indexOf("tasks/install-pinned-bun.yml")).toBeLessThan(
      deploy.indexOf("Install exactly the audited migration dependencies"),
    );
    expect(deploy).toContain("become_user: p2party-pkg");
    expect(readAnsible("group_vars/all/vars.yml")).toContain(
      'migration_tooling: "/var/lib/p2party-migration-tooling"',
    );
  });

  test("a binary is deployed only with a build record naming the pinned Bun, and staged byte for byte", () => {
    const entries = deployEntries();
    const buildAt = entries.findIndex(
      (e) =>
        e.name ===
        "Build the binary and check its build record on this machine",
    );
    expect(buildAt).toBe(1);
    const build = entries[buildAt]!;
    expect(build.hosts).toBe("signaling_production");
    expect(build.gather_facts).toBe(false);
    expect(build.any_errors_fatal).toBe(true);
    expect(build.vars?.ansible_become).toBe(false);
    expect(build.tasks!.length).toBe(1);
    const [wrapper] = build.tasks! as (PlaybookTask & {
      run_once?: boolean;
      delegate_to?: string;
    })[];
    expect(wrapper!.run_once).toBe(true);
    expect(wrapper!.delegate_to).toBe("localhost");
    const names = flatten(wrapper!.block!).map((t) => t.name);
    const order = [
      "Build the Linux binary from this repo",
      "Write the build record beside the binary",
      "Confirm the binary exists before touching the host",
      "Parse the build record",
      "Require a build record that matches the binary and the pinned Bun",
    ];
    for (let i = 1; i < order.length; i++)
      expect(names.indexOf(order[i - 1]!), order[i]).toBeLessThan(
        names.indexOf(order[i]!),
      );
    const record = flatten(wrapper!.block!).find(
      (t) => t.name === "Record how the binary was built",
    )!;
    expect(record.when).toBe("not (skip_build | default(false) | bool)");
    const write = flatten(wrapper!.block!).find(
      (t) => t.name === "Write the build record beside the binary",
    )!;
    expect(write.copy?.dest).toBe("{{ build_record_path }}");
    expect(build.vars?.build_record_path).toBe(
      "{{ repo_path }}/{{ binary_name }}.build.json",
    );
    expect(
      Object.keys(
        (write.vars as unknown as { build_record: object }).build_record,
      ),
    ).toEqual(["artefact", "sha512", "bun", "commit", "dirty"]);
    // A missing or damaged record parses to nothing instead of failing the
    // parse, so the check names it.
    const read = flatten(wrapper!.block!).find(
      (t) => t.name === "Read the build record",
    )!;
    expect(read.rescue?.map((t) => t.name)).toEqual([
      "Treat a missing or unreadable build record as none",
    ]);
    // The record check has no `when`: it also guards --skip-build.
    const check = flatten(wrapper!.block!).find(
      (t) =>
        t.name ===
        "Require a build record that matches the binary and the pinned Bun",
    )!;
    expect(check.when).toBeUndefined();
    expect((check.assert as { that: string[] }).that).toEqual([
      "build_record.sha512 | default('') == built_binary.stat.checksum",
      "build_record.bun | default('') == bun.version",
    ]);
    // After staging, inside the prepare block, before any worker stops: the
    // staged file is read (not run) and must be the built one.
    const play = playWithTask(deploy, "Apply migrations against Postgres");
    const at = (name: string) => position(play, name);
    const prepare = task(
      play,
      "Prepare the release without touching the running workers",
    );
    const inBlock = (prepare.block ?? []).map((t) => t.name);
    const stage = inBlock.indexOf("Stage the compiled binary");
    expect(inBlock.slice(stage + 1, stage + 3)).toEqual([
      "Read the staged binary's SHA-512",
      "Require the staged binary to be the one built",
    ]);
    expect(task(play, "Read the staged binary's SHA-512").stat).toEqual({
      path: "{{ release_staging }}/p2party-server",
      follow: false,
      checksum_algorithm: "sha512",
    });
    expect(
      (
        task(play, "Require the staged binary to be the one built").assert as {
          that: string[];
        }
      ).that,
    ).toEqual([
      "staged_binary.stat.isreg | default(false)",
      "staged_binary.stat.checksum | default('') == built_binary.stat.checksum",
    ]);
    expect(at("Require the staged binary to be the one built")).toBeLessThan(
      at("Stop and disable every signaling worker before migrating"),
    );
  });

  test("no task executes a staged artefact as root", () => {
    const plays = trackedAnsible("playbooks/").map((file) => ({
      file,
      plays: Bun.YAML.parse(readAnsible(file)) as Raw[],
    }));
    expect(plays.length).toBeGreaterThan(0);
    expect(rootExecutions(plays)).toEqual([]);
  });

  test("the root-execution check catches every way a task can run a worker-writable path", () => {
    // The five mutations the review showed passing the first version, each
    // in a play that, like deploy.yml's, runs as root by default.
    const mutation = (name: string, task: Raw) => ({
      file: `mutation ${name}`,
      plays: [
        {
          hosts: "signaling_production",
          become: true,
          tasks: [{ name, ...task }],
        },
      ],
    });
    const mutations = [
      mutation("M1 env wrapper in the first position", {
        command:
          "env BUN_BE_BUN=1 {{ release_staging }}/p2party-server --version",
      }),
      mutation("M2 the host's Bun without become_user", {
        command: { argv: ["{{ bun.install_dir }}/bin/bun", "--version"] },
      }),
      mutation("M3 a validate option", {
        template: {
          src: "x.j2",
          dest: "/etc/x",
          validate: "{{ release_staging }}/p2party-server %s",
        },
      }),
      mutation("M4 an argument position", {
        command: { argv: ["bun", "{{ release_staging }}/x.js"] },
      }),
      mutation("M5 the expect module", {
        "ansible.builtin.expect": {
          command: "{{ release_staging }}/p2party-server",
          responses: {},
        },
      }),
    ];
    expect(rootExecutions(mutations)).toEqual(
      mutations.map(
        (m) => `${m.file}: ${String((m.plays[0]!.tasks[0] as Raw).name)}`,
      ),
    );
    // The same program run as the app account, or on this machine, is fine.
    expect(
      rootExecutions([
        mutation("as the app account", {
          command: { argv: ["{{ bun.install_dir }}/bin/bun", "--version"] },
          become_user: "{{ app.user }}",
        }),
        mutation("delegated to this machine", {
          command: { argv: ["{{ bun.install_dir }}/bin/bun", "--version"] },
          delegate_to: "localhost",
          vars: { ansible_become: false },
        }),
      ]),
    ).toEqual([]);
  });

  test("no test enumerates deploy/ by walking directories", () => {
    // A directory listing under deploy/ in a working tree includes ignored
    // files (vault, inventory, state); tests take tracked files from git.
    const list = Bun.spawnSync(["git", "ls-files", "-z", "--", "tests/"], {
      cwd: repoRoot,
      stdout: "pipe",
    });
    expect(list.exitCode).toBe(0);
    const testFiles = list.stdout
      .toString()
      .split("\0")
      .filter((f) => f.endsWith(".ts"));
    expect(testFiles.length).toBeGreaterThan(0);
    const WALK =
      /\b(readdirSync|readdir|opendirSync|opendir|globSync|glob|Glob)\s*\(/g;
    const offenders: string[] = [];
    for (const file of testFiles) {
      const source = readFileSync(join(repoRoot, file), "utf8");
      // Names bound, directly or through each other, to a path under deploy/.
      const deployNames = new Set<string>();
      for (let grew = true; grew;) {
        grew = false;
        for (const [, name, value] of source.matchAll(
          /\b(?:const|let|var)\s+(\w+)\s*=\s*([^;]*);/g,
        ))
          if (
            !deployNames.has(name!) &&
            (/["'`][^"'`]*\bdeploy\b/.test(value!) ||
              [...deployNames].some((n) =>
                new RegExp(`\\b${n}\\b`).test(value!),
              ))
          ) {
            deployNames.add(name!);
            grew = true;
          }
      }
      for (const call of source.matchAll(WALK)) {
        let depth = 1;
        let end = call.index! + call[0].length;
        while (end < source.length && depth > 0) {
          if (source[end] === "(") depth++;
          if (source[end] === ")") depth--;
          end++;
        }
        const argument = source.slice(call.index! + call[0].length, end - 1);
        if (
          /\bdeploy\b/.test(argument) ||
          [...deployNames].some((n) => new RegExp(`\\b${n}\\b`).test(argument))
        )
          offenders.push(
            `${file}:${source.slice(0, call.index!).split("\n").length}`,
          );
      }
    }
    expect(offenders).toEqual([]);
  });

  test("every playbook starts with the local pre-flight before any host is contacted", () => {
    const playbooks = trackedAnsible("playbooks/").filter(
      (f) => f !== "playbooks/local-preflight.yml",
    );
    expect(playbooks.sort()).toEqual([
      "playbooks/deploy.yml",
      "playbooks/fleet-apt-maintenance.yml",
      "playbooks/hosted-relay.yml",
      "playbooks/initial-setup.yml",
      "playbooks/install-postgres.yml",
      "playbooks/postgres-tls.yml",
      "playbooks/rendezvous.yml",
      "playbooks/setup-coturn.yml",
      "playbooks/setup-wireguard.yml",
      "playbooks/site.yml",
      "playbooks/staging.yml",
      "playbooks/upgrade-coturn.yml",
      "playbooks/upgrade-postgres.yml",
    ]);
    for (const file of playbooks) {
      const [first] = Bun.YAML.parse(readAnsible(file)) as {
        import_playbook?: string;
      }[];
      expect(first?.import_playbook, file).toBe("local-preflight.yml");
    }
    // No facts, and every task delegated to localhost: no host is contacted.
    const play = preflightPlay();
    expect(play.gather_facts).toBe(false);
    for (const t of play.tasks)
      expect([t.delegate_to, t.run_once], t.name).toEqual(["localhost", true]);
  });

  test("the README's host Bun instructions name the pinned release", () => {
    const section = deployReadme.slice(
      deployReadme.indexOf("## Which Bun, and where it is checked"),
      deployReadme.indexOf("## Host software"),
    );
    expect(section).toContain(`\`bun@${bunPin}\``);
    // Every release the section names is the pinned one.
    const named = [...section.matchAll(/bun-v(\d+\.\d+\.\d+)/g)].map(
      (m) => m[1],
    );
    expect(named.length).toBeGreaterThan(0);
    expect(new Set(named)).toEqual(new Set([bunPin]));
    expect(section).toContain("F3DCC08A8572C0749B3E18888EAB4D40A7B22B59");
  });

  test("bumping the pin without its hashes fails", () => {
    // vars.yml keys the recorded SHA-512 values by Bun version, and so does the
    // README's table; the pinned version must have both Linux zips in each,
    // with the same values. (The pre-flight refuses a pin with no entry.)
    const recorded = allVars.bun.release_sha512[bunPin];
    expect(recorded, `no hashes recorded for Bun ${bunPin}`).toBeDefined();
    expect(Object.keys(recorded!).sort()).toEqual(["aarch64", "x64"]);
    const rows = [
      ...deployReadme.matchAll(
        /^\| `(\d+\.\d+\.\d+)` +\| `bun-linux-(\w+)\.zip` +\| `([0-9a-f]{128})` +\|$/gm,
      ),
    ].map(([, version, arch, sha512]) => ({ version, arch, sha512 }));
    for (const [arch, sha512] of Object.entries(recorded!)) {
      expect(sha512, arch).toMatch(/^[0-9a-f]{128}$/);
      expect(rows).toContainEqual({ version: bunPin, arch, sha512 });
    }
    expect(localPreflight()).toContain("bun.version in bun.release_sha512");
    expect(pinnedBunTasks()).toContain(
      "bun.release_sha512[bun.version][bun_release_arch]",
    );
  });

  test("CI installs the Bun that package.json pins", () => {
    // setup-bun at the pinned commit reads package.json's packageManager for
    // bun-version-file (src/utils.ts, FILE_VERSION_READERS["package.json"]).
    const workflow = Bun.YAML.parse(
      readFileSync(join(repoRoot, ".github", "workflows", "ci.yml"), "utf8"),
    ) as {
      jobs: Record<
        string,
        { steps: { uses?: string; with?: Record<string, string> }[] }
      >;
    };
    const setups = Object.values(workflow.jobs).flatMap((job) =>
      job.steps.filter((step) => step.uses?.startsWith("oven-sh/setup-bun@")),
    );
    expect(setups.length).toBeGreaterThan(0);
    for (const step of setups)
      expect(step.with).toEqual({ "bun-version-file": "package.json" });
    expect(
      readFileSync(join(repoRoot, ".github", "workflows", "ci.yml"), "utf8"),
    ).not.toMatch(/bun-version:/);
  });
});

describe("public TLS", () => {
  /** The Caddy templates: the signaling host's Caddyfile and its site files. */
  const caddyTemplates = () =>
    trackedAnsible("templates/", [".j2"])
      .filter(
        (file) =>
          file === "templates/Caddyfile.j2" || file.endsWith(".caddy.j2"),
      )
      .map((file) => ({ file, text: readAnsible(file) }));
  const policy = [
    "(p2party_tls) {",
    "\ttls {",
    "\t\tprotocols tls1.3",
    "\t\tcurves {{ 'x25519mlkem768' if tls_require_post_quantum_key_exchange | bool else 'x25519mlkem768 x25519' }}",
    "\t}",
    "}",
  ].join("\n");
  /** Site addresses opened at the start of a line of a Caddy template. */
  const siteAddresses = (text: string) =>
    text.split("\n").filter((line) => /^(?![\s#(]).+ \{$/.test(line));
  /** Every task of a tracked playbook or task file, blocks expanded. */
  const tasksOf = (file: string): Raw[] => {
    const expand = (tasks: Raw[]): Raw[] =>
      tasks.flatMap((t) => [
        t,
        ...["block", "rescue", "always"].flatMap((key) =>
          Array.isArray(t[key]) ? expand(t[key] as Raw[]) : [],
        ),
      ]);
    return (Bun.YAML.parse(readAnsible(file)) as Raw[]).flatMap((entry) => {
      const sections = ["pre_tasks", "tasks", "post_tasks", "handlers"].filter(
        (key) => Array.isArray(entry[key]),
      );
      return sections.length > 0
        ? sections.flatMap((key) => expand(entry[key] as Raw[]))
        : expand([entry]);
    });
  };
  const imported = (t: PlaybookTask) =>
    t.import_tasks ?? (t as unknown as Raw)["ansible.builtin.import_tasks"];

  /** Each `reverse_proxy … {` block of a Caddy template, its braces matched. */
  const proxyBlocks = (text: string): string[] =>
    [...text.matchAll(/reverse_proxy [^\n]*\{\n/g)].map((match) => {
      let depth = 1;
      let end = match.index + match[0].length;
      for (; depth > 0; end++)
        if (text[end] === "{") depth++;
        else if (text[end] === "}") depth--;
      return text.slice(match.index, end);
    });

  test("every proxy that can carry a WebSocket keeps it ten minutes past a Caddy reload", () => {
    // Measured on Caddy 2.11.9: a reload unloads every proxy, and without
    // stream_close_delay the WebSockets it carries close at once (1001).
    const delay = /^\s*stream_close_delay 10m$/m;
    // The signaling site proxies the signaling workers, the one process that
    // accepts WebSockets (the signal role, src/index.ts): every proxy in it,
    // /ws and the rest, in both port layouts.
    expect(readFileSync(join(repoRoot, "src/index.ts"), "utf8")).toContain(
      'const signaling = roles.has("signal")',
    );
    const signaling = proxyBlocks(caddyfile);
    expect(signaling.length).toBe(3);
    for (const block of signaling) expect(block).toMatch(delay);
    // So does the staging site, whose server has the signal role.
    const staging = proxyBlocks(readAnsible("templates/staging.caddy.j2"));
    expect(staging.length).toBe(1);
    expect(staging[0]).toMatch(delay);
    expect(readAnsible("templates/staging.env.j2")).toContain(
      "\nP2PARTY_ROLES=signal\n",
    );
    // The other sites proxy processes without the signal role, which serve
    // no WebSocket: the introduction workers, the relay host's grant issuer,
    // and the ledger's two RPC paths on a signaling worker, which upgrades
    // /ws alone.
    const others = caddyTemplates().filter(
      ({ file }) =>
        !["templates/Caddyfile.j2", "templates/staging.caddy.j2"].includes(
          file,
        ),
    );
    expect(others.map(({ file }) => file).sort()).toEqual([
      "templates/proxied-relay.caddy.j2",
      "templates/rendezvous.caddy.j2",
    ]);
    const sites = readAnsible("templates/rendezvous.caddy.j2");
    expect(proxyBlocks(sites).length).toBe(2);
    expect(sites).toContain("@ledger path /rpc /rpc/health\n");
    expect(sites).toContain(
      "reverse_proxy {% for port in rendezvous_gateway_ports %}",
    );
    expect(readAnsible("playbooks/rendezvous.yml")).toContain(
      'dest: /etc/p2party-rendezvous/introduce.env\n        mode: "0600"\n        content: |\n          P2PARTY_ROLES=introduce\n',
    );
    expect(readAnsible("templates/p2party-server@.service.j2")).toContain(
      "EnvironmentFile=/etc/p2party-rendezvous/introduce.env\n",
    );
    expect(readAnsible("templates/proxied-relay.caddy.j2")).toContain(
      "reverse_proxy {{ network.coturn }}:{{ operator_relay_http_port }} {",
    );
    expect(readAnsible("playbooks/hosted-relay.yml")).toContain(
      "P2PARTY_ROLES=lookup,relay\n",
    );
    // The README says what a reload does, including the first one.
    const section = deployReadme
      .slice(deployReadme.indexOf("### Caddy reloads and open WebSockets"))
      .replace(/\s+/g, " ");
    expect(section).toContain("ten minutes later instead of at once");
    expect(section).toContain(
      "The reload that installs 0.12.2's Caddyfile still closes them at once",
    );
  });

  test("one TLS policy is written once and every public site imports it first", () => {
    const templates = caddyTemplates();
    expect(templates.map((t) => t.file).sort()).toEqual([
      "templates/Caddyfile.j2",
      "templates/proxied-relay.caddy.j2",
      "templates/rendezvous.caddy.j2",
      "templates/staging.caddy.j2",
    ]);
    for (const { file, text } of templates) {
      const owner = file === "templates/Caddyfile.j2";
      expect(text.split(policy).length - 1, file).toBe(owner ? 1 : 0);
      expect(
        text.match(/\btls\s*\{|\bprotocols\b|\bcurves\b/g)?.length ?? 0,
        file,
      ).toBe(owner ? 3 : 0);
    }
    expect(siteAddresses(caddyfile)).toEqual(["{{ domains.signaling }} {"]);
    expect(caddyfile).toContain(
      "{{ domains.signaling }} {\n\timport p2party_tls\n",
    );
    const sites = readAnsible("templates/rendezvous.caddy.j2");
    expect(siteAddresses(sites)).toEqual([
      "{{ origin | regex_replace('^https://', '') }} {",
    ]);
    expect(sites).toContain(
      "{{ origin | regex_replace('^https://', '') }} {\n    import p2party_tls\n",
    );
    const staging = readAnsible("templates/staging.caddy.j2");
    expect(siteAddresses(staging)).toEqual(["{{ staging.domain }} {"]);
    expect(staging).toContain(
      "{{ staging.domain }} {\n    import p2party_tls\n",
    );
    // The site file is imported after the policy is defined.
    expect(
      caddyfile.indexOf("import /etc/caddy/p2party-sites/*.caddy"),
    ).toBeGreaterThan(caddyfile.indexOf(policy));
  });

  test("TLS 1.3 is hybrid-only by default; production explicitly permits the X25519 fallback", () => {
    expect(allVars.tls_require_post_quantum_key_exchange).toBe(true);
    expect(
      (
        Bun.YAML.parse(productionVars) as {
          tls_require_post_quantum_key_exchange?: boolean;
        }
      ).tls_require_post_quantum_key_exchange,
    ).toBe(false);
    expect(
      trackedAnsible("").filter((file) =>
        /^\s*tls_require_post_quantum_key_exchange\s*:/m.test(
          readAnsible(file),
        ),
      ),
    ).toEqual(["group_vars/all/vars.yml", "group_vars/production/vars.yml"]);
    const uncommented = (text: string) =>
      text
        .split("\n")
        .filter((line) => !/^\s*#/.test(line))
        .join("\n");
    for (const { file, text } of caddyTemplates())
      expect(uncommented(text.replace(policy, "")), file).not.toMatch(
        /tls1\.[012]\b|\bx25519\b|secp(?:256|384|521)r1|\bp(?:256|521)\b/i,
      );
  });

  test("certificates use ECDSA P-384 keys", () => {
    const start = caddyfile.indexOf("\n{\n");
    const globalBlock = caddyfile.slice(
      start,
      caddyfile.indexOf("\n}\n", start),
    );
    expect(globalBlock).toContain("\n\tkey_type p384\n");
    for (const { file, text } of caddyTemplates())
      expect(text.match(/\bkey_type\b.*/g) ?? [], file).toEqual(
        file === "templates/Caddyfile.j2" ? ["key_type p384"] : [],
      );
  });

  test("no public site asks for an Ed25519 certificate, which every browser engine refuses", () => {
    for (const { file, text } of caddyTemplates())
      expect(text, file).not.toMatch(/key_type\s+ed25519/i);
  });

  test("Caddy is installed at the pinned release, held there, and required before any configuration is rendered", () => {
    expect(allVars.caddy_version).toMatch(/^\d+\.\d+\.\d+$/);
    const install = tasksOf("tasks/install-pinned-caddy.yml");
    expect(
      install.find((t) => t.name === "Install the pinned Caddy release")?.apt,
    ).toMatchObject({ name: "caddy={{ caddy_version }}" });
    expect(
      install.find((t) => t.name === "Hold Caddy at the pinned release")
        ?.dpkg_selections,
    ).toEqual({ name: "caddy", selection: "hold" });
    expect(readAnsible("tasks/require-pinned-caddy.yml")).toContain(
      "== 'v' ~ caddy_version",
    );
    const required = "Require the pinned Caddy before its configuration";
    const setup = playWithTask(initialSetup, required);
    const release = playWithTask(deploy, required);
    const front = playWithTask(
      readAnsible("playbooks/rendezvous.yml"),
      required,
    );
    for (const play of [setup, release, front])
      expect(imported(task(play, required))).toBe(
        "{{ playbook_dir }}/../tasks/require-pinned-caddy.yml",
      );
    expect(position(setup, "Install the pinned release of Caddy")).toBeLessThan(
      position(setup, required),
    );
    expect(position(setup, required)).toBeLessThan(
      position(setup, "Deploy Caddyfile"),
    );
    expect(position(release, required)).toBeLessThan(
      position(release, "Render the candidate Caddy configuration"),
    );
    const policyFirst =
      "Require the shared TLS policy before a site imports it";
    expect(position(front, required)).toBeLessThan(
      position(front, policyFirst),
    );
    expect(position(front, policyFirst)).toBeLessThan(
      position(front, "Install the two Caddy virtual hosts"),
    );
    // Staging checks the same things, from the same task files, before its
    // site file.
    const staging = playWithTask(
      readAnsible("playbooks/staging.yml"),
      "Install the staging site",
    );
    for (const play of [front, staging]) {
      expect(imported(task(play, required))).toBe(
        "{{ playbook_dir }}/../tasks/require-pinned-caddy.yml",
      );
      expect(imported(task(play, policyFirst))).toBe(
        "{{ playbook_dir }}/../tasks/require-caddy-tls-policy.yml",
      );
    }
    expect(position(staging, required)).toBeLessThan(
      position(staging, policyFirst),
    );
    expect(position(staging, policyFirst)).toBeLessThan(
      position(staging, "Install the staging site"),
    );
    expect(readAnsible("tasks/require-caddy-tls-policy.yml")).toContain(
      'argv: [grep, -Fxc, "(p2party_tls) {", /etc/caddy/Caddyfile]',
    );
    const section = deployReadme.slice(deployReadme.indexOf("## Public TLS"));
    expect(section).toContain(`Caddy ${allVars.caddy_version}`);
  });

  test("the Caddy-only rollout tags select the Caddy tasks and nothing else", () => {
    const tagged = (file: string, tag: string) =>
      tasksOf(file)
        .filter((t) => ((t.tags as string[] | undefined) ?? []).includes(tag))
        .map((t) => t.name);
    expect(tagged("playbooks/initial-setup.yml", "caddy_package")).toEqual([
      "Install the pinned release of Caddy",
      "Require the pinned Caddy before its configuration",
    ]);
    expect(tagged("playbooks/initial-setup.yml", "caddy_config")).toEqual([
      "Require the pinned Caddy before its configuration",
      "Ensure Caddy's log directory belongs to caddy",
      "Ensure Caddy's log files exist and belong to caddy",
      "Deploy Caddyfile",
      "Keep Caddy's log files owned by caddy after validation",
    ]);
    expect(tagged("playbooks/rendezvous.yml", "caddy_config")).toEqual([
      "Require the pinned Caddy before its configuration",
      "Require the shared TLS policy before a site imports it",
      "Install the two Caddy virtual hosts",
      "Import the managed services on the running host",
      "Validate the complete Caddy configuration including any updated import",
      "Reload Caddy onto the introduction sites",
    ]);
  });

  test("Ansible reads the public sites only through the pinned Bun, whose TLS offers the hybrid", () => {
    const files = [
      ...trackedAnsible("playbooks/"),
      ...trackedAnsible("tasks/"),
    ];
    // Ansible's `uri` runs on the host's Python (OpenSSL 3.0): loopback only.
    const uriReads = files.flatMap((file) =>
      tasksOf(file).flatMap((t) =>
        Object.entries(t)
          .filter(([key]) => /^(ansible\.builtin\.)?uri$/.test(key))
          .map(([, args]) => `${file}: ${String((args as Raw).url)}`),
      ),
    );
    expect(uriReads.length).toBeGreaterThan(0);
    expect(
      uriReads.filter((read) => !read.includes(": http://127.0.0.1:")),
    ).toEqual([]);
    const shellClients = files.filter((file) =>
      /\b(curl|wget)\b[^\n]*(domains\.|p2party\.com)/.test(readAnsible(file)),
    );
    expect(shellClients).toEqual([]);
    expect(deploy.match(/argv: "\{\{ read_json\.argv \+ \[/g)?.length).toBe(2);
  });

  test("TURN over TLS accepts TLS 1.3 only, and each relay playbook checks the running listener", () => {
    expect(turnserverConfig).toMatch(/^no-tlsv1_2$/m);
    expect(turnserverConfig).not.toMatch(/^(cipher-list|ec-curve-name)=/m);
    const check = "Verify that the TLS listener accepts TLS 1.3 only";
    for (const playbook of [
      "playbooks/hosted-relay.yml",
      "playbooks/setup-coturn.yml",
    ]) {
      const play = playWithTask(readAnsible(playbook), check);
      expect(imported(task(play, check)), playbook).toBe(
        "{{ playbook_dir }}/../tasks/require-coturn-tls13.yml",
      );
    }
    const listener = readAnsible("tasks/require-coturn-tls13.yml");
    expect(listener).toContain(
      "handshake -tls1_3 | grep -F 'Protocol version: TLSv1.3'",
    );
    expect(listener).toContain(
      "if handshake -tls1_2 | grep -F 'Protocol version:'; then",
    );
    expect(readAnsible("tasks/activate-upstream-coturn.yml")).toContain(
      "grep -F 'Protocol version: TLSv1.3'",
    );
  });

  test("the website's edge refuses TLS 1.2", () => {
    const edge = readFileSync(
      join(repoRoot, "deploy/terraform/p2party_frontend_tls.tf"),
      "utf8",
    );
    expect(edge).toMatch(/^\s*min_tls_version\s+=\s+"1\.3"$/m);
    expect(edge).not.toMatch(/min_tls_version\s+=\s+"1\.[0-2]"/);
  });
});

describe("staging", () => {
  const playbook = () => readAnsible("playbooks/staging.yml");
  const play = () =>
    playWithTask(playbook(), "Install the staging site") as Play & {
      vars: Record<string, string>;
    };
  const vars = () =>
    (
      Bun.YAML.parse(productionVars) as {
        staging: Record<string, string | number>;
      }
    ).staging;
  const named = (name: string) => task(play(), name) as unknown as Raw;
  /** The tasks of the block run when staging_present is `when`. */
  const branch = (when: string) =>
    flatten(
      play().tasks.filter((t) => t.when === when && t.block) as PlaybookTask[],
    );

  test("one playbook with a present and an absent state, and production reads none of its variables", () => {
    expect(play().vars.staging_present).toBe(
      "{{ (staging_state | default('present')) == 'present' }}",
    );
    const present = branch("staging_present");
    const absent = branch("not staging_present");
    expect(present.length).toBeGreaterThan(20);
    expect(absent.length).toBeGreaterThan(8);
    // Every task is in one of the two branches, after the one check.
    expect(play().tasks.map((t) => t.when ?? "always")).toEqual([
      "always",
      "staging_present",
      "not staging_present",
    ]);
    // Only the staging files name the staging variables.
    const users = trackedAnsible("", [".yml", ".yaml", ".j2"]).filter((file) =>
      /\{\{[^}]*\bstaging\.\w/.test(readAnsible(file)),
    );
    expect(users.sort()).toEqual([
      "playbooks/staging.yml",
      "templates/p2party-staging.service.j2",
      "templates/staging.caddy.j2",
      "templates/staging.env.j2",
    ]);
  });

  test("the controller builds in a new private directory, removed at the end, and no controller step names a fixed path in a shared temporary directory", () => {
    const present = play().tasks.find((t) => t.when === "staging_present")!;
    const create = present.block![0] as unknown as Raw;
    expect(create.name).toBe(
      "Create a private build directory on this machine",
    );
    // mkdtemp: a new directory, mode 0700, that no other user made first.
    expect(create["ansible.builtin.tempfile"]).toEqual({
      state: "directory",
      prefix: "p2party-staging.",
    });
    expect(create.register).toBe("staging_build");
    expect(create.delegate_to).toBe("localhost");
    expect(create.run_once).toBe(true);
    // Every build path is that directory's.
    expect(playbook()).not.toContain("build_dir");
    expect(vars()).not.toHaveProperty("build_dir");
    for (const name of [
      "Extract that commit into the build directory",
      "Build the Linux binary of that commit",
      "Install the binary",
      "Install the commit's Prisma schema, migrations and config",
      "Install the website build",
    ])
      expect(JSON.stringify(named(name))).toContain("{{ staging_build.path }}");
    // Removed whether the run succeeds or fails.
    const removal = present.always![0] as unknown as Raw;
    expect(removal.name).toBe("Remove the private build directory");
    expect(removal["ansible.builtin.file"]).toEqual({
      path: "{{ staging_build.path }}",
      state: "absent",
    });
    expect(removal.delegate_to).toBe("localhost");
    expect(removal.when).toBe("staging_build.path is defined");
    // Nothing tracked under deploy/ansible, the example controller
    // configuration included, names a fixed path under /tmp or /var/tmp.
    const shared = /(?:^|[^\w$}.~-])\/(?:private\/)?(?:var\/)?tmp(?:\/|\b)/m;
    const files = trackedAnsible("", [
      ".yml",
      ".yaml",
      ".j2",
      ".example",
      ".sh",
      ".mjs",
      ".py",
      ".json",
    ]);
    expect(files).toContain("ansible.cfg.example");
    expect(files.filter((file) => shared.test(readAnsible(file)))).toEqual([]);
    expect(shared.test("dest: /tmp/x")).toBe(true);
    expect(shared.test('dir="/var/tmp/x"')).toBe(true);
    expect(shared.test('"$WORK/tmp"')).toBe(false);
    // The rehearsal's work directory falls back to one without TMPDIR, and is
    // refused unless this user owns it.
    const rehearsal = readFileSync(
      join(repoRoot, "deploy/rehearsal/run.sh"),
      "utf8",
    );
    expect(rehearsal).toContain('  mkdir -p "$WORK"\nfi\n');
    expect(
      rehearsal.indexOf('chmod 0700 "$WORK" 2>/dev/null || refuse'),
    ).toBeGreaterThan(rehearsal.indexOf('  mkdir -p "$WORK"\nfi\n'));
  });

  test("the staging server has its own port, account, database, state and door secret, and the operator's one key", () => {
    const staging = vars();
    const production = Bun.YAML.parse(productionVars) as {
      signaling_ports: number[];
      signaling_workers: number;
      rendezvous_gateway_ports: number[];
    };
    const workers = production.signaling_ports.flatMap((port) =>
      Array.from({ length: production.signaling_workers }, (_, i) => port + i),
    );
    expect(staging.port).toBe(5960);
    expect([
      ...workers,
      ...production.rendezvous_gateway_ports,
      5911,
      5912,
      5920,
      5933,
    ]).not.toContain(staging.port);
    expect(playbook()).toContain(
      "staging.port | int not in production_ports | map('int') | list",
    );
    expect(staging.user).toBe("p2party-staging");
    expect(staging.database).toBe("p2party_staging");
    // The unit's StateDirectory is the state directory.
    const unit = readAnsible("templates/p2party-staging.service.j2");
    expect(staging.state_dir).toBe("/var/lib/p2party-staging");
    expect(unit).toContain(
      "StateDirectory={{ staging.state_dir | basename }}\n",
    );
    expect(unit).toContain("User={{ staging.user }}\n");
    expect(unit).toContain("ProtectHome=yes\n");
    const environment = readAnsible("templates/staging.env.j2");
    const lines = environment
      .split("\n")
      .filter((line) => line && !line.startsWith("#"));
    expect(lines).toEqual([
      "SIGNALING_HOST={{ staging.domain }}",
      "P2PARTY_ORIGIN=https://{{ staging.domain }}",
      "P2PARTY_ROLES=signal",
      "P2PARTY_OPERATOR_KEY_FILE={{ staging.state_dir }}/operator-ed25519.pem",
      "P2PARTY_RELAY_ISSUER=http://{{ network.coturn }}:{{ operator_relay_http_port }}",
      "P2PARTY_RELAY_ISSUER_ORIGIN=https://{{ domains.signaling }}",
      "DATABASE_URL={{ staging_database_url }}&connection_limit=4",
      "DOOR_TAG_SECRET={{ staging_door_tag_secret }}",
      "TRUST_LOCAL_PROXY=true",
      "SIGNALING_WORKERS=1",
      "MAX_CONNECTIONS=500",
      "SIGNALING_BIND_HOST=127.0.0.1",
    ]);
    // The issuer the signaling workers use, and no vault secret.
    expect(readAnsible("templates/signaling.env.j2")).toContain(lines[4]!);
    expect(environment).not.toContain("vault_");
    // The door secret and the password are made on the host.
    const secrets = named(
      "Create the staging database password and door secret once",
    );
    expect(secrets.loop).toEqual(["database-password", "door-tag-secret"]);
    expect(String(secrets["ansible.builtin.shell"])).toContain(
      "openssl rand -hex 48",
    );
    // The operator's one key, by the signaling service's task.
    const key = named(
      "Give the staging server a copy of the operator's one key",
    );
    expect(key["ansible.builtin.include_tasks"]).toBe(
      "{{ playbook_dir }}/../tasks/operator-key.yml",
    );
    expect(key.vars).toEqual({
      operator_key_file: "{{ staging.state_dir }}/operator-ed25519.pem",
      operator_key_owner: "{{ staging.user }}",
      operator_key_group: "{{ staging.user }}",
    });
    // Before it serves, it proves it signs with the introduction workers' key.
    expect(
      position(play(), "Require one operator key for both"),
    ).toBeGreaterThan(
      position(play(), "Start the staging server on the new release"),
    );
  });

  test("its database comes from the one dedicated-owner task, and absent drops it", () => {
    const create = named("Create the staging database and its owner");
    expect(create["ansible.builtin.import_tasks"]).toBe(
      "{{ playbook_dir }}/../tasks/owned-database.yml",
    );
    expect((create.vars as Raw).owned_database).toBe("{{ staging.database }}");
    const replica = Bun.YAML.parse(
      readAnsible("tasks/hazel-replica-database.yml"),
    ) as Raw[];
    expect(
      replica.find(
        (t) =>
          t.name === "Create the second ledger database with a dedicated owner",
      )?.["ansible.builtin.import_tasks"],
    ).toBe("{{ playbook_dir }}/../tasks/owned-database.yml");
    const owned = readAnsible("tasks/owned-database.yml");
    expect(owned).toContain("CREATE ROLE %I LOGIN NOSUPERUSER NOCREATEDB");
    expect(owned).toContain('REVOKE ALL ON DATABASE :"owned" FROM PUBLIC;');
    const drop = named("Drop the staging database and its owner");
    expect(drop.delegate_to).toBe("{{ groups['databases_production'][0] }}");
    const sql = String(
      (drop["ansible.builtin.command"] as { stdin: string }).stdin,
    );
    expect(sql).toContain("DROP DATABASE IF EXISTS %I WITH (FORCE)");
    expect(sql).toContain("DROP ROLE IF EXISTS %I");
    // The migrations run as the staging account, with the tooling deploy.yml
    // installed, once its Prisma release is the commit's.
    const migrate = named(
      "Apply the commit's migrations to the staging database",
    );
    const argv = (migrate["ansible.builtin.command"] as { argv: string[] })
      .argv;
    expect(argv).toContain("--uid={{ staging.user }}");
    expect(argv.slice(-2)).toEqual(["migrate", "deploy"]);
    expect(
      position(play(), "Require the staging commit's Prisma release"),
    ).toBeLessThan(
      position(play(), "Apply the commit's migrations to the staging database"),
    );
  });

  test("the site sends the server's three paths to its port, serves the website with the edge's headers, and reloads Caddy only for a changed site file", () => {
    const site = readAnsible("templates/staging.caddy.j2");
    expect(site).toContain(
      "@server path /ws /health /.well-known/p2party-server.json\n",
    );
    expect(site).toContain("reverse_proxy 127.0.0.1:{{ staging.port }} {");
    expect(site).toContain("header_up X-Real-IP {client_ip}");
    expect(site).toContain("root * {{ staging.site_root }}");
    // The five headers, exactly as Terraform sets them on p2party.com.
    const edge = readFileSync(
      join(repoRoot, "deploy/terraform/p2party_frontend_headers.tf"),
      "utf8",
    );
    const block = edge.slice(
      edge.indexOf("frontend_response_headers = {"),
      edge.indexOf("\n  }\n", edge.indexOf("frontend_response_headers = {")),
    );
    const terraform: Record<string, string> = {};
    const csp = /"Content-Security-Policy" = join\("; ", \[([\s\S]*?)\]\)/.exec(
      block,
    )!;
    terraform["Content-Security-Policy"] = [...csp[1]!.matchAll(/"([^"]+)"/g)]
      .map((m) => m[1])
      .join("; ");
    for (const [, name, value] of block.matchAll(
      /^\s*"([A-Za-z-]+)"\s*=\s*"([^"]*)"/gm,
    ))
      terraform[name!] = value!;
    const caddy: Record<string, string> = {};
    const headers = site.slice(site.indexOf("header {"));
    for (const [, name, value] of headers
      .slice(0, headers.indexOf("}"))
      .matchAll(/^\s+([A-Za-z-]+) "(.*)"$/gm))
      caddy[name!] = value!;
    expect(Object.keys(terraform).length).toBe(5);
    expect(caddy).toEqual(terraform);
    // Only a changed or removed site file reloads Caddy, which closes the
    // WebSockets it proxies, production's included, ten minutes later.
    expect(named("Reload Caddy onto the staging site").when).toBe(
      "staging_site.changed",
    );
    expect(named("Reload Caddy without the staging site").when).toBe(
      "staging_site_removed.changed",
    );
    const validate = task(
      play(),
      "Validate the complete Caddy configuration with the staging site",
    );
    expect(validate.rescue?.[0]?.name).toBe(
      "Remove the staging site that failed validation",
    );
    expect(
      position(
        play(),
        "Validate the complete Caddy configuration with the staging site",
      ),
    ).toBeLessThan(position(play(), "Reload Caddy onto the staging site"));
    const section = deployReadme
      .slice(deployReadme.indexOf("## Staging"))
      .replace(/\s+/g, " ");
    expect(section).toContain(
      "The run that installs the staging site and the run that removes it each reload Caddy, and a reload closes the signaling WebSockets open at that moment ten minutes later, production's included",
    );
    expect(section).toContain("Choose a quiet time for those two runs.");
  });

  test("absent removes everything present creates", () => {
    const removed = named(
      "Remove the staging release, environment, key, state and website",
    );
    expect(removed.loop).toEqual([
      "{{ staging.release_root }}",
      "{{ staging.config_dir }}",
      "{{ staging.state_dir }}",
      "{{ staging.site_root }}",
    ]);
    const created = named("Create the staging directories").loop as {
      path: string;
    }[];
    for (const { path } of created) expect(removed.loop).toContain(path);
    expect(
      (named("Remove the staging unit")["ansible.builtin.file"] as Raw).path,
    ).toBe("/etc/systemd/system/p2party-staging.service");
    expect(
      (named("Remove the staging site")["ansible.builtin.file"] as Raw).path,
    ).toBe("{{ staging_site_file }}");
    expect(
      (named("Remove the staging account")["ansible.builtin.user"] as Raw)
        .state,
    ).toBe("absent");
  });

  test("absent stops the server and deletes its key copy before any step that can fail on another service", () => {
    const at = (name: string) => position(play(), name);
    const removed =
      "Remove the staging release, environment, key, state and website";
    // The key copy is in the state directory that step deletes.
    const key = named(
      "Give the staging server a copy of the operator's one key",
    ).vars as Raw;
    expect(String(key.operator_key_file)).toStartWith(
      "{{ staging.state_dir }}/",
    );
    expect(named(removed).loop).toContain("{{ staging.state_dir }}");
    expect(at("Stop and disable the staging server")).toBeLessThan(at(removed));
    for (const later of [
      "Remove the staging site",
      "Validate the Caddy configuration without the staging site",
      "Reload Caddy without the staging site",
      "Drop the staging database and its owner",
      "Remove the staging account",
    ])
      expect(at(removed)).toBeLessThan(at(later));
  });

  test("it builds only a commit on a reviewed branch, before anything is built or any host is changed", () => {
    expect((vars() as Raw).reviewed_branches).toEqual([
      "master",
      "fix/door-review-server",
    ]);
    const find = named("Find the commit on the reviewed branches");
    // Ancestor of, or equal to, the local branch's tip: refs/heads, never a
    // remote-tracking ref the public origin moves.
    expect(find["ansible.builtin.command"]).toEqual({
      argv: [
        "git",
        "-C",
        "{{ repo_path }}",
        "merge-base",
        "--is-ancestor",
        "{{ staging_commit.stdout }}",
        "refs/heads/{{ item }}",
      ],
    });
    expect(find.loop).toBe("{{ staging.reviewed_branches }}");
    // A missing branch or any git error counts as not reviewed.
    expect(find.failed_when).toBe(false);
    expect(
      (named("Require a reviewed commit")["ansible.builtin.assert"] as Raw)
        .that,
    ).toEqual([
      "staging_reviewed.results | selectattr('rc', 'equalto', 0) | list | length > 0",
    ]);
    const at = (name: string) => position(play(), name);
    expect(at("Name the commit to build")).toBeLessThan(
      at("Find the commit on the reviewed branches"),
    );
    expect(at("Find the commit on the reviewed branches")).toBeLessThan(
      at("Require a reviewed commit"),
    );
    expect(at("Require a reviewed commit")).toBeLessThan(
      at("Extract that commit into the build directory"),
    );
    // Both on this machine, in the block that builds.
    const build = task(
      play(),
      "Build the staging server from a commit, on this machine",
    ) as unknown as Raw;
    expect(build.delegate_to).toBe("localhost");
    const names = (build.block as Raw[]).map((t) => t.name);
    expect(names).toContain("Find the commit on the reviewed branches");
    expect(names).toContain("Require a reviewed commit");
    const section = deployReadme
      .slice(deployReadme.indexOf("## Staging"))
      .replace(/\s+/g, " ");
    expect(section).toContain(
      "It runs with the operator key; remove it after the test.",
    );
    expect(section).toContain(
      "Staging is meant to exist for one phone test: run it, try the release, and remove it the same day",
    );
  });
});

describe("database access", () => {
  type Command = { argv: string[]; stdin: string };
  const taskFile = (file: string) => Bun.YAML.parse(readAnsible(file)) as Raw[];
  const access = () => {
    const tasks = taskFile("tasks/database-access.yml");
    expect(tasks.length).toBe(1);
    return tasks[0]!;
  };
  const command = (t: Raw) => t["ansible.builtin.command"] as Command;
  const logins = [
    "p2party_rendezvous",
    "p2party_rendezvous_paid",
    "p2party_turn",
  ];
  const accessFile = "{{ playbook_dir }}/../tasks/database-access.yml";

  test("PUBLIC may neither connect to nor create temporary tables in any database, and the production database admits its owner and the listed logins", () => {
    const t = access();
    const { argv, stdin } = command(t);
    expect(t.delegate_to).toBe("{{ groups['databases_production'][0] }}");
    expect(t.run_once).toBe(true);
    // runuser needs root, whatever the importing play's become_user.
    expect(t.become).toBe(true);
    expect(t.become_user).toBe("root");
    expect(argv.slice(0, 5)).toEqual([
      "runuser",
      "-u",
      "postgres",
      "--",
      "psql",
    ]);
    expect(argv).toContain("ON_ERROR_STOP=1");
    expect(argv).toContain("database={{ vault_postgres_db_name }}");
    expect(argv).toContain(
      "logins={{ ([vault_postgres_user] + database_logins) | join(',') }}",
    );
    expect((t.vars as Raw).database_logins).toEqual(logins);
    // Names reach the SQL only as psql variables, never through Jinja.
    expect(stdin).not.toContain("{{");
    // One transaction, so a refusal or an error changes nothing.
    expect(stdin.startsWith("BEGIN;\n")).toBe(true);
    expect(stdin).toContain("\nCOMMIT;\n");
    // Every database that takes connections, template1 and postgres included.
    expect(stdin).toContain(
      "SELECT format('REVOKE CONNECT, TEMPORARY ON DATABASE %I FROM PUBLIC', datname)\n  FROM pg_database WHERE datallowconn ORDER BY datname\n\\gexec",
    );
    // CONNECT only, on the production database, to the listed logins that exist.
    expect(stdin.match(/GRANT /g)).toEqual(["GRANT "]);
    expect(stdin).toContain(
      "SELECT format('GRANT CONNECT ON DATABASE %I TO %I', :'database', rolname)\n  FROM pg_roles WHERE rolname = ANY (string_to_array(:'logins', ','))",
    );
    // A login that owns no database and is not listed is refused before the
    // first change: it could connect to nothing afterwards.
    expect(stdin).toContain("RAISE EXCEPTION USING MESSAGE");
    expect(stdin).toContain(
      "WHERE rolcanlogin AND NOT rolsuper\n    AND NOT EXISTS (SELECT FROM pg_database WHERE datdba = r.oid)\n    AND rolname <> ALL (string_to_array(:'logins', ','))",
    );
    expect(stdin.indexOf("RAISE EXCEPTION")).toBeLessThan(
      stdin.indexOf("REVOKE"),
    );
    // Reported changed only when an access list changed.
    expect(t.register).toBe("database_access");
    expect(t.changed_when).toBe(
      "'P2PARTY DATABASE ACCESS CHANGED' in database_access.stdout",
    );
    expect(stdin).toContain(
      "\\if :changed\n\\echo P2PARTY DATABASE ACCESS CHANGED\n\\endif",
    );
  });

  test("every login a playbook creates owns its database or is listed", () => {
    const created = new Set<string>();
    for (const file of trackedAnsible("", [".yml", ".yaml", ".j2"]))
      for (const [, role] of readAnsible(file).matchAll(
        /CREATE ROLE ([a-z_][a-z0-9_]*)/g,
      ))
        created.add(role!);
    expect([...created].sort()).toEqual(logins);
    // The others: the production database's owner, the one login the
    // postgresql_user module makes, and the owners of tasks/owned-database.yml.
    const users = trackedAnsible("playbooks/").flatMap((file) =>
      (Bun.YAML.parse(readAnsible(file)) as Partial<Play>[]).flatMap((p) =>
        flatten(p.tasks ?? [])
          .map(
            (t) =>
              (t as unknown as Raw)["community.postgresql.postgresql_user"],
          )
          .filter((args) => args !== undefined)
          .map((args) => `${file}: ${String((args as Raw).name)}`),
      ),
    );
    expect(users).toEqual([
      "playbooks/install-postgres.yml: {{ vault_postgres_user }}",
    ]);
    expect(installPostgres).toContain('owner: "{{ vault_postgres_user }}"');
    expect(readAnsible("tasks/owned-database.yml")).toContain(
      "CREATE DATABASE %I OWNER %I', :'owned', :'owned'",
    );
  });

  test("the dedicated owners may hold 8 connections each, set by the task that creates them", () => {
    const owned = taskFile("tasks/owned-database.yml");
    expect(owned.length).toBe(1);
    const { argv, stdin } = command(owned[0]!);
    expect(argv).toContain("limit={{ owned_database_connection_limit | int }}");
    expect(stdin).toContain("SELECT 1 / (:limit > 0)::int;");
    expect(stdin).toContain(
      "CREATE ROLE %I LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION CONNECTION LIMIT %s', :'owned', :limit)",
    );
    // On every run, so a login made before the limit gets it too.
    expect(stdin).toContain(
      "ALTER ROLE :\"owned\" CONNECTION LIMIT :limit PASSWORD '{{ owned_database_password }}';",
    );
    expect(stdin).toContain('REVOKE ALL ON DATABASE :"owned" FROM PUBLIC;');
    expect(stdin).toContain('GRANT CONNECT ON DATABASE :"owned" TO :"owned";');
    // The staging server's and the testnet replica's.
    const { staging } = Bun.YAML.parse(productionVars) as {
      staging: { connection_limit: number };
    };
    expect(staging.connection_limit).toBe(8);
    const stagingImport = task(
      playWithTask(
        readAnsible("playbooks/staging.yml"),
        "Create the staging database and its owner",
      ),
      "Create the staging database and its owner",
    ) as unknown as Raw;
    expect((stagingImport.vars as Raw).owned_database_connection_limit).toBe(
      "{{ staging.connection_limit }}",
    );
    const replica = taskFile("tasks/hazel-replica-database.yml").find(
      (t) =>
        t.name === "Create the second ledger database with a dedicated owner",
    )!;
    expect((replica.vars as Raw).owned_database_connection_limit).toBe(8);
  });

  test("every playbook that creates a login applies it after, before the login's service starts", () => {
    const importers = trackedAnsible("playbooks/").filter((file) =>
      readAnsible(file).includes(accessFile),
    );
    expect(importers.sort()).toEqual([
      "playbooks/hosted-relay.yml",
      "playbooks/install-postgres.yml",
      "playbooks/rendezvous.yml",
      "playbooks/staging.yml",
    ]);
    const order = (
      file: string,
      created: string,
      applied: string,
      started: string[],
    ) => {
      const play = playWithTask(readAnsible(file), applied);
      const t = task(play, applied) as unknown as Raw;
      expect(t["ansible.builtin.import_tasks"]).toBe(accessFile);
      expect(position(play, created)).toBeLessThan(position(play, applied));
      for (const start of started)
        expect(position(play, applied)).toBeLessThan(position(play, start));
      return t;
    };
    order(
      "playbooks/staging.yml",
      "Create the staging database and its owner",
      "Keep the staging login out of the production databases",
      [
        "Validate the staging environment as the staging account",
        "Apply the commit's migrations to the staging database",
        "Start the staging server on the new release",
      ],
    );
    order(
      "playbooks/rendezvous.yml",
      "Provision the separate Hazel replica database and its restricted login",
      "Let the introduction logins connect, and no login that is not named",
      [
        "Apply only the changed paid worker configuration",
        "Start and verify the configured integrated server workers",
        "Start local native verification on the second database",
      ],
    );
    order(
      "playbooks/rendezvous.yml",
      "Provision booking credentials and role-specific database rights",
      "Let the introduction logins connect, and no login that is not named",
      [],
    );
    order(
      "playbooks/hosted-relay.yml",
      "Give the relay its grant schema and only a boolean seat check",
      "Let the relay's login connect, and no login that is not named",
      ["Select and start the supervised owner"],
    );
    // Alone, with --tags database_access.
    const alone = order(
      "playbooks/install-postgres.yml",
      "Create database",
      "Let each database admit only the logins that use it",
      [],
    );
    expect(alone.tags).toEqual(["database_access"]);
    const section = deployReadme
      .slice(deployReadme.indexOf("## Database access"))
      .replace(/\s+/g, " ");
    expect(section).toContain(
      "ansible-playbook playbooks/install-postgres.yml --tags database_access",
    );
    expect(section).toContain(
      "**Safe to run while production serves.** The task changes privileges only, in one transaction. PostgreSQL checks CONNECT when a session starts and never again",
    );
    expect(section).toContain(
      "`install-postgres.yml`, `rendezvous.yml`, `hosted-relay.yml` and `staging.yml`",
    );
  });
});
