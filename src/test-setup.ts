// See pi-studio's docs/dev/test-constraints.md, "Three environment variables relocate the config and session trees".
delete process.env.PI_CODING_AGENT_DIR;
delete process.env.PI_CODING_AGENT_SESSION_DIR;
delete process.env.CLAUDE_CONFIG_DIR;
