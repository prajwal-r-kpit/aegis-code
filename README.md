# Aegis Code

Aegis Code (`aegis-code`) is a company-oriented coding-agent workspace based on the MIT-licensed [T3 Code source](https://github.com/pingdotgg/t3code).

**This is an unofficial fork, independently maintained and not affiliated with or endorsed by T3 Tools, Inc.**

## Status

Rebranding is in progress. Beacon SSO and company model-gateway integration are not implemented yet. This checkout is not a production-approved company deployment.

The initial scope is desktop and locally served web clients. Coding agents run on the machine owning the workspace, alongside Git worktrees, terminals, diffs, checkpoints, and approval controls. Existing providers still require their own approved installation and credentials.

Internal `@t3tools/*` workspace names and protocol identifiers may remain for upstream compatibility; they are not published Aegis packages.

## Development

Follow the toolchain requirements in `package.json` and the [development runbook](docs/operations/00_development.md). Install Vite+ through your approved software channel, then run from the repository root:

```sh
vp i
vp run dev
```

Use the pairing URL printed by the runner. Do not use upstream installers or published `t3` packages to install this fork.

Validate with `vp run check:changed`, focused `vp lint <files>`, `vp run --filter <package> typecheck`, and `vp test run <files>`.

## Distribution

Signed builds and internal deployment approval are pending. Future releases belong to [prajwal-r-kpit/aegis-code](https://github.com/prajwal-r-kpit/aegis-code/releases). No Aegis mobile app or hosted relay is currently provided.

Do not configure upstream T3 Connect production credentials. Company authentication, approved model access, update hosting, and endpoint-security approval must be completed before rollout. Never store credentials in the repository or managed-policy files.

Inherited documentation describes upstream functionality and may still refer to upstream names, services, and commands. It is a technical reference, not a promise that those services are provided by this fork.

## License and attribution

Preserve the original [MIT License](LICENSE), copyright, and third-party notices when distributing builds. Upstream branding is not covered by the source license; see the original [trademark policy](TRADEMARK.md). Aegis Code must not imply upstream affiliation.
