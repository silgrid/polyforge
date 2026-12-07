
## v0.3.0, the run summaries read back by lane (polyforge#388, rc.2)

AIHub answers `GET /api/v1/run-summaries?lane=<name>` (`project`,
`since`, `until`, `after`, `limit` optional): one lane's run summaries,
newest session end first, across the projects the key reads, at most 200
a page, each with its work item's slug and project. A lane's analysis
reads it through the station's own key; no table or column changes. An
older AIHub answers its router's plain 404, which the analysis reports as
an AIHub that predates run summaries.
