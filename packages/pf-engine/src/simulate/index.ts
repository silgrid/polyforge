// @polyforge/pf-engine/simulate — Go: internal/polyforge/simulate (polyforge#286 dev.29 D2e): a lane's test
// scenarios run through the real execution driver over an in-process stub step agent in a temporary capsule (`pf
// workflows simulate`), the scenario reader `pf workflows check` judges with, and the generated scenarios of
// `--auto`. Every execution.json write rides the driver's single transition entry point — no second model of the
// workflow. Nothing outside the temporary capsule is touched: no station, no aihub, no repository, no lane script.
// Reachability: the `pf workflows` CLI only (a step agent is refused the verb like every management verb); it adds
// no station or aihub route. Import from this entry only.

export * from './scenario.ts';
export * from './auto.ts';
export * from './run.ts';
