{{- define "iris.image" -}}
{{- if not (regexMatch "^sha256:[0-9a-f]{64}$" (.digest | default "")) -}}
  {{- fail "image.digest and sandboxImage.digest must be sha256:<64 lowercase hex digits>" -}}
{{- end -}}
{{- printf "%s@%s" (required "image repository is required" .repository) .digest -}}
{{- end -}}

{{- define "iris.selector" -}}
app.kubernetes.io/name: iris
app.kubernetes.io/instance: {{ .release | quote }}
app.kubernetes.io/component: {{ .component }}
{{- end -}}
