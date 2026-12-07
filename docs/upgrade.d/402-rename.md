
## v0.3.0, a file tree's rename no longer overwrites an entry that took the new name (polyforge#402, rc.2)

The file tree's 重命名 could silently overwrite a file that appeared at the new name in the microseconds between the service's check and its rename. A rename now never covers what holds the new name: a taken name answers 409 「已有同名的文件或文件夹：<名>」 and the entry someone put there keeps its content. Rolling back to rc.1 brings the window back.
