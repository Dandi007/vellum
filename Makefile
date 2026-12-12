.PHONY: e2e e2e-sqlite e2e-postgres e2e-restart e2e-pbt e2e-migration e2e-mutation

e2e:
	@bash e2e/run-e2e.sh all

e2e-sqlite:
	@bash e2e/run-e2e.sh sqlite

e2e-postgres:
	@bash e2e/run-e2e.sh postgres

e2e-restart:
	@bash e2e/run-e2e.sh restart

e2e-pbt:
	@bash e2e/run-e2e.sh pbt

e2e-migration:
	@bash e2e/run-e2e.sh migration

e2e-mutation:
	@bash e2e/run-mutation-check.sh
