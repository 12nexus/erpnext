# ERPNext image with the 12Nexus changes laid over the stock release.
# The stock image already has the built JS/CSS bundles and installs erpnext in
# editable mode with assets symlinked, so copying the Python and plain asset
# files over it is enough (no bundle rebuild). Keep BASE on the same version
# as the branch point of this fork.
ARG BASE=frappe/erpnext:v16.50.0
FROM ${BASE}
COPY --chown=frappe:frappe erpnext /home/frappe/frappe-bench/apps/erpnext/erpnext
