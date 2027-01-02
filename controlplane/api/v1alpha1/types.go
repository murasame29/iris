package v1alpha1

import (
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

// TaskSpec は依頼者とリポジトリを固定する。
type TaskSpec struct {
	// +kubebuilder:validation:Pattern=`^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`
	OwnerID string `json:"ownerID"`
	// +kubebuilder:validation:Pattern=`^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$`
	Repository string `json:"repository"`
	// 内部 CI で検証する Task にだけ、管理側が設定する。API の入力からは設定できない。
	CI *CISpec `json:"ci,omitempty"`
}

type TaskStatus struct {
	Conditions []metav1.Condition `json:"conditions,omitempty"`
}

// +kubebuilder:object:root=true
// +kubebuilder:subresource:status
// +kubebuilder:resource:scope=Namespaced
type Task struct {
	metav1.TypeMeta   `json:",inline"`
	metav1.ObjectMeta `json:"metadata,omitempty"`

	Spec   TaskSpec   `json:"spec"`
	Status TaskStatus `json:"status,omitempty"`
}

// +kubebuilder:object:root=true
type TaskList struct {
	metav1.TypeMeta `json:",inline"`
	metav1.ListMeta `json:"metadata,omitempty"`
	Items           []Task `json:"items"`
}

// RunPhase は Run の状態遷移を表す。
// +kubebuilder:validation:Enum=Queued;Running;Retryable;Succeeded;Failed;Cancelled
type RunPhase string

const (
	RunQueued    RunPhase = "Queued"
	RunRunning   RunPhase = "Running"
	RunRetryable RunPhase = "Retryable"
	RunSucceeded RunPhase = "Succeeded"
	RunFailed    RunPhase = "Failed"
	RunCancelled RunPhase = "Cancelled"
)

type RunSpec struct {
	// +kubebuilder:validation:MinLength=1
	TaskName string `json:"taskName"`
	// +kubebuilder:validation:Pattern=`^[a-f0-9]{40}$`
	BaseSHA string `json:"baseSHA"`
	// 管理者の許可リストに載るプロファイル名。未指定なら管理者の既定値を使う。
	Profile string `json:"profile,omitempty"`
	// +kubebuilder:validation:MinLength=1
	Instruction string `json:"instruction"`
	// この時刻を過ぎた Run は停止して回収する。
	Deadline metav1.Time `json:"deadline"`
	// 未指定なら 1。0 を明示すると修正を行わない。
	// +kubebuilder:default=1
	// +kubebuilder:validation:Minimum=0
	// +kubebuilder:validation:Maximum=1
	MaxRepairs *int32 `json:"maxRepairs,omitempty"`
	// 停止要求。true にすると Sandbox を回収する。
	Cancel bool `json:"cancel,omitempty"`
	// 内部 CI で検証して修正する場合に指定する。管理側だけが設定する。
	CI *CISpec `json:"ci,omitempty"`
}

// CISpec は内部 Git のリポジトリと、固定したテスト件数を指す。
type CISpec struct {
	// +kubebuilder:validation:Pattern=`^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$`
	Repository string `json:"repository"`
	// +kubebuilder:validation:Minimum=1
	Tests int32 `json:"tests"`
}

// RepairStep は修正ループの段階。
// +kubebuilder:validation:Enum=BaseCI;Fix;FixCI;Done
type RepairStep string

const (
	StepBaseCI RepairStep = "BaseCI"
	StepFix    RepairStep = "Fix"
	StepFixCI  RepairStep = "FixCI"
	StepDone   RepairStep = "Done"
)

type CIResult struct {
	RunID   int64  `json:"runID"`
	JobID   int64  `json:"jobID"`
	Verdict string `json:"verdict"`
	Reason  string `json:"reason,omitempty"`
}

// RepairStatus は ベース SHA の CI、修正、修正 SHA の CI の進み具合を持つ。
type RepairStatus struct {
	Step RepairStep `json:"step"`
	// Fixer を呼ぶ前に true にする。呼び出し後に状態が不明なら、自動で再実行せずに失敗にする。
	FixClaimed bool      `json:"fixClaimed,omitempty"`
	FixSHA     string    `json:"fixSHA,omitempty"`
	BaseCI     *CIResult `json:"baseCI,omitempty"`
	FixCI      *CIResult `json:"fixCI,omitempty"`
}

type RunStatus struct {
	// +kubebuilder:default=Queued
	Phase RunPhase `json:"phase,omitempty"`
	// 現在の試行番号。未開始なら未設定。
	Attempt *int32 `json:"attempt,omitempty"`
	// 払い出した Sandbox の UID。一致しない Sandbox には入力を渡さない。
	SandboxUID string `json:"sandboxUID,omitempty"`
	// 内部 CI の修正ループの状態。spec.ci がないときは未設定。
	Repair *RepairStatus `json:"repair,omitempty"`
	// +listType=map
	// +listMapKey=type
	Conditions []metav1.Condition `json:"conditions,omitempty"`
}

// +kubebuilder:object:root=true
// +kubebuilder:subresource:status
// +kubebuilder:printcolumn:name="Phase",type=string,JSONPath=`.status.phase`
// +kubebuilder:printcolumn:name="Attempt",type=integer,JSONPath=`.status.attempt`
type Run struct {
	metav1.TypeMeta   `json:",inline"`
	metav1.ObjectMeta `json:"metadata,omitempty"`

	Spec   RunSpec   `json:"spec"`
	Status RunStatus `json:"status,omitempty"`
}

// +kubebuilder:object:root=true
type RunList struct {
	metav1.TypeMeta `json:",inline"`
	metav1.ListMeta `json:"metadata,omitempty"`
	Items           []Run `json:"items"`
}

// +kubebuilder:validation:Enum=Succeeded;Failed;Cancelled
type AttemptOutcome string

type AttemptSpec struct {
	RunName string `json:"runName"`
	// +kubebuilder:validation:Minimum=0
	// +kubebuilder:validation:Maximum=2
	Number int32 `json:"number"`
	// +kubebuilder:validation:Pattern=`^[a-f0-9]{40}$`
	SHA string `json:"sha"`
}

type AttemptStatus struct {
	Outcome    AttemptOutcome `json:"outcome,omitempty"`
	CIRunID    string         `json:"ciRunID,omitempty"`
	SandboxUID string         `json:"sandboxUID,omitempty"`
	FinishedAt *metav1.Time   `json:"finishedAt,omitempty"`
}

// +kubebuilder:object:root=true
// +kubebuilder:subresource:status
type Attempt struct {
	metav1.TypeMeta   `json:",inline"`
	metav1.ObjectMeta `json:"metadata,omitempty"`

	Spec   AttemptSpec   `json:"spec"`
	Status AttemptStatus `json:"status,omitempty"`
}

// +kubebuilder:object:root=true
type AttemptList struct {
	metav1.TypeMeta `json:",inline"`
	metav1.ListMeta `json:"metadata,omitempty"`
	Items           []Attempt `json:"items"`
}

type ApprovalSpec struct {
	RunName string `json:"runName"`
	// +kubebuilder:validation:Pattern=`^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$`
	Repository string `json:"repository"`
	// +kubebuilder:validation:MinLength=1
	Branch string `json:"branch"`
	// +kubebuilder:validation:Pattern=`^[a-f0-9]{40}$`
	BaseSHA string `json:"baseSHA"`
	// +kubebuilder:validation:Pattern=`^[a-f0-9]{40}$`
	HeadSHA string `json:"headSHA"`
}

type ApprovalStatus struct {
	// 一回消費の正は PostgreSQL に置く。ここには結果の写しだけを持つ。
	Consumed bool `json:"consumed,omitempty"`
}

// +kubebuilder:object:root=true
// +kubebuilder:subresource:status
type Approval struct {
	metav1.TypeMeta   `json:",inline"`
	metav1.ObjectMeta `json:"metadata,omitempty"`

	Spec   ApprovalSpec   `json:"spec"`
	Status ApprovalStatus `json:"status,omitempty"`
}

// +kubebuilder:object:root=true
type ApprovalList struct {
	metav1.TypeMeta `json:",inline"`
	metav1.ListMeta `json:"metadata,omitempty"`
	Items           []Approval `json:"items"`
}

func init() {
	SchemeBuilder.Register(
		&Task{}, &TaskList{},
		&Run{}, &RunList{},
		&Attempt{}, &AttemptList{},
		&Approval{}, &ApprovalList{},
	)
}
