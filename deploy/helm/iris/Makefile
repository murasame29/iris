bases := ../../../controlplane/config/crd/bases

.PHONY: sync-crds check-crds
sync-crds:
	mkdir -p crds
	cp $(bases)/*.yaml crds/
	$(MAKE) check-crds

check-crds:
	diff -ru $(bases) crds
