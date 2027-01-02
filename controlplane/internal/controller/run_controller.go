package controller

import (
	"context"

	ctrl "sigs.k8s.io/controller-runtime"
	"sigs.k8s.io/controller-runtime/pkg/client"

	irisv1 "github.com/murasame29/iris/controlplane/api/v1alpha1"
)

// RunReconciler は Run を reconcile する。G0 では対象の取得だけを行う。
type RunReconciler struct {
	client.Client
}

// +kubebuilder:rbac:groups=iris.murasame29.dev,resources=runs,verbs=get;list;watch
// +kubebuilder:rbac:groups=iris.murasame29.dev,resources=runs/status,verbs=get

func (r *RunReconciler) Reconcile(ctx context.Context, req ctrl.Request) (ctrl.Result, error) {
	var run irisv1.Run
	if err := r.Get(ctx, req.NamespacedName, &run); err != nil {
		return ctrl.Result{}, client.IgnoreNotFound(err)
	}
	return ctrl.Result{}, nil
}

func (r *RunReconciler) SetupWithManager(mgr ctrl.Manager) error {
	return ctrl.NewControllerManagedBy(mgr).For(&irisv1.Run{}).Complete(r)
}
