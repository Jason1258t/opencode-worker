# Domain modules

Follow [architecture boundaries](../docs/architecture-boundaries.md): import other domains through their public index, keep dependencies in the declared direction, and inject storage, configuration and transport through contracts. Put concrete SQLite access in storage, not business logic. Do not expand legacy exceptions to make a new violation pass.
