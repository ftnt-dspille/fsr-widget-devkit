# Lab install (no release)

Put a widget on a lab box to test it and take pictures without cutting a release.
A release comes only after the change is reviewed.

```python
from pyfsr.instances import InstanceRegistry
from pyfsr.widget_dev import rewrite_widget_version, pack_widget, set_widget_compatibility

client = InstanceRegistry.load().client("<instance>")
rewrite_widget_version("widgets-src/<name>", "1.0.<n>")   # new patch number for each install
tgz = pack_widget("widgets-src/<name>", "/tmp/<name>.tgz")
# Box on an older FortiSOAR than info.json lists? Patch a copy:
# set_widget_compatibility(tgz, ["8.0.0"])
client.widgets.deploy(tgz)
```

- Always use a new version. Never install over the same version.
- Confirm the box loaded it: the asset paths on the page carry `<name>-1.0.<n>`.
- Order: build, lab install, pictures for review, review, then `make release` if asked.
