{{- define "sharedoc.name" -}}
{{- .Chart.Name | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/*
Release names may contain dots, Service names may not. Truncated to 41 characters so that
"<fullname>-postgresql" stays within the 52 characters a StatefulSet name may have.
*/}}
{{- define "sharedoc.fullname" -}}
{{- $name := ternary .Release.Name (printf "%s-%s" .Release.Name .Chart.Name) (contains .Chart.Name .Release.Name) }}
{{- $name | replace "." "-" | trunc 41 | trimSuffix "-" }}
{{- end }}

{{- define "sharedoc.labels" -}}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" }}
app.kubernetes.io/name: {{ include "sharedoc.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end }}

{{/* Selector labels; call with (dict "ctx" $ "component" "app") */}}
{{- define "sharedoc.selectorLabels" -}}
app.kubernetes.io/name: {{ include "sharedoc.name" .ctx }}
app.kubernetes.io/instance: {{ .ctx.Release.Name }}
app.kubernetes.io/component: {{ .component }}
{{- end }}

{{- define "sharedoc.secretName" -}}
{{- default (include "sharedoc.fullname" .) .Values.existingSecret }}
{{- end }}

{{- define "sharedoc.postgresql.host" -}}
{{- printf "%s-postgresql" (include "sharedoc.fullname" .) }}
{{- end }}

{{- define "sharedoc.s3.host" -}}
{{- printf "%s-s3" (include "sharedoc.fullname" .) }}
{{- end }}

{{- define "sharedoc.s3.externalSecretName" -}}
{{- default (printf "%s-external-s3" (include "sharedoc.fullname" .)) .Values.externalS3.existingSecret }}
{{- end }}

{{- define "sharedoc.publicUrl" -}}
{{- if .Values.publicUrl }}
{{- .Values.publicUrl | trimSuffix "/" }}
{{- else if .Values.ingress.enabled }}
{{- printf "%s://%s" (ternary "https" "http" .Values.ingress.tls.enabled) (required "ingress.host is required" .Values.ingress.host) }}
{{- else }}
{{- fail "set publicUrl (the public base URL of the share links) when ingress.enabled is false" }}
{{- end }}
{{- end }}

{{/*
Value of a generated secret key: the explicit value, else the value already stored in the release's
Secret (so upgrades keep it), else a new random string.
*/}}
{{- define "sharedoc.generated" -}}
{{- $existing := lookup "v1" "Secret" .ctx.Release.Namespace (include "sharedoc.fullname" .ctx) }}
{{- if and $existing $existing.data (hasKey $existing.data .key) }}
{{- index $existing.data .key | b64dec }}
{{- else }}
{{- randAlphaNum 40 }}
{{- end }}
{{- end }}
