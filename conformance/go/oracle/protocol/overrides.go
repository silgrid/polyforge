package protocol

type OverrideStepView struct {
	ID                  string              `json:"id"`
	Status              string              `json:"status,omitempty"`
	Skippable           bool                `json:"skippable"`
	Models              []string            `json:"models,omitempty"`
	ModelsBy            string              `json:"models_by,omitempty"`
	ModelsAt            string              `json:"models_at,omitempty"`
	Skip                *bool               `json:"skip,omitempty"`
	SkipBy              string              `json:"skip_by,omitempty"`
	SkipAt              string              `json:"skip_at,omitempty"`
	Params              []OverrideParamView `json:"params,omitempty"`
	Pending             bool                `json:"pending,omitempty"`
	Effective           []string            `json:"effective,omitempty"`
	Source              string              `json:"source,omitempty"`
	CanOverrideModels   bool                `json:"can_override_models"`
	ModelOverrideReason string              `json:"model_override_reason,omitempty"`
	ModelEffectScope    string              `json:"model_effect_scope,omitempty"`
}

type OverrideParamView struct {
	Name  string `json:"name"`
	Value string `json:"value"`
	By    string `json:"by,omitempty"`
	At    string `json:"at,omitempty"`
}

type OverrideView struct {
	WorkItem string             `json:"work_item"`
	Posture  string             `json:"posture"`
	Steps    []OverrideStepView `json:"steps"`
}

type OverrideWriteRequest struct {
	Step        string         `json:"step"`
	Operator    string         `json:"operator,omitempty"`
	Models      []string       `json:"models,omitempty"`
	ClearModels bool           `json:"clear_models,omitempty"`
	Skip        *bool          `json:"skip,omitempty"`
	Param       *OverrideParam `json:"param,omitempty"`
	ClearParam  string         `json:"clear_param,omitempty"`
}

type OverrideParam struct {
	Name  string `json:"name"`
	Value string `json:"value"`
}

type OverrideWriteResult struct {
	WorkItem  string           `json:"work_item"`
	Changed   bool             `json:"changed"`
	Posture   string           `json:"posture"`
	Published bool             `json:"published"`
	Note      string           `json:"note,omitempty"`
	Step      OverrideStepView `json:"step"`
}

type ParamFinalView struct {
	Name   string `json:"name"`
	Value  string `json:"value"`
	Source string `json:"source"`
}

type ParamsStepView struct {
	ID     string           `json:"id"`
	Status string           `json:"status,omitempty"`
	Params []ParamFinalView `json:"params"`
}

type ParamsView struct {
	WorkItem string           `json:"work_item"`
	Posture  string           `json:"posture"`
	Steps    []ParamsStepView `json:"steps"`
}
