{{/*
Shared naming and labelling. Centralised because a selector is immutable after
first install: if two templates compute matchLabels even slightly differently,
the Deployment cannot be upgraded in place and has to be deleted and recreated.
*/}}

{{- define "url-shortener.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "url-shortener.fullname" -}}
{{- if .Values.fullnameOverride -}}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- $name := default .Chart.Name .Values.nameOverride -}}
{{- if contains $name .Release.Name -}}
{{- .Release.Name | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .Release.Name $name | trunc 63 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}
{{- end -}}

{{- define "url-shortener.chart" -}}
{{- printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{/*
Full label set, including version. Applied to metadata only — never to
selectors, because app.kubernetes.io/version changes on every release and a
selector containing it would orphan the previous ReplicaSet's pods.
*/}}
{{- define "url-shortener.labels" -}}
helm.sh/chart: {{ include "url-shortener.chart" . }}
{{ include "url-shortener.selectorLabels" . }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
app.kubernetes.io/part-of: url-shortener
{{- end -}}

{{/*
Selector labels: the immutable subset. Nothing that changes between releases
may appear here.
*/}}
{{- define "url-shortener.selectorLabels" -}}
app.kubernetes.io/name: {{ include "url-shortener.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}

{{- define "url-shortener.api.selectorLabels" -}}
{{ include "url-shortener.selectorLabels" . }}
app.kubernetes.io/component: api
{{- end -}}

{{- define "url-shortener.worker.selectorLabels" -}}
{{ include "url-shortener.selectorLabels" . }}
app.kubernetes.io/component: worker
{{- end -}}

{{- define "url-shortener.serviceAccountName" -}}
{{- if .Values.serviceAccount.create -}}
{{- default (include "url-shortener.fullname" .) .Values.serviceAccount.name -}}
{{- else -}}
{{- default "default" .Values.serviceAccount.name -}}
{{- end -}}
{{- end -}}

{{/*
Image reference.

Digest wins over tag when both are set. A tag can be repointed at different
bytes after it has been scanned and approved; a digest cannot, which is the
only way "the thing we tested" and "the thing running" are provably identical.
*/}}
{{- define "url-shortener.image" -}}
{{- $tag := default .Chart.AppVersion .Values.image.tag -}}
{{- if .Values.image.digest -}}
{{- printf "%s@%s" .Values.image.repository .Values.image.digest -}}
{{- else -}}
{{- printf "%s:%s" .Values.image.repository $tag -}}
{{- end -}}
{{- end -}}

{{/*
Name of the Secret the pods read. Both modes converge on one name so the
Deployment's envFrom does not have to branch — and so switching modes does not
force a spec change that triggers an unrelated rollout.
*/}}
{{- define "url-shortener.secretName" -}}
{{- if eq .Values.secrets.mode "external" -}}
{{- default (printf "%s-secrets" (include "url-shortener.fullname" .)) .Values.secrets.existingSecret -}}
{{- else -}}
{{- printf "%s-secrets" (include "url-shortener.fullname" .) -}}
{{- end -}}
{{- end -}}

{{- define "url-shortener.configMapName" -}}
{{- printf "%s-config" (include "url-shortener.fullname" .) -}}
{{- end -}}

{{/*
Checksum of the rendered ConfigMap, stamped onto pod templates.

Without it, `helm upgrade` with only a config change updates the ConfigMap and
changes nothing else — envFrom is read once at process start, so the running
pods keep the old configuration indefinitely and the release looks applied when
it is not.

Deliberately NOT extended to the Secret: in `external` mode the Secret is
written by the External Secrets Operator outside Helm's view, so its checksum is
unavailable at render time. Secret rotation restarts pods via the pipeline.
*/}}
{{- define "url-shortener.configChecksum" -}}
{{- include (print $.Template.BasePath "/configmap.yaml") . | sha256sum -}}
{{- end -}}

{{/*
Container env shared by every workload. POD_NAME and friends are surfaced so a
log line or a metric can be traced to a specific replica after the pod is gone.
*/}}
{{- define "url-shortener.podEnv" -}}
- name: POD_NAME
  valueFrom:
    fieldRef:
      fieldPath: metadata.name
- name: POD_NAMESPACE
  valueFrom:
    fieldRef:
      fieldPath: metadata.namespace
- name: NODE_NAME
  valueFrom:
    fieldRef:
      fieldPath: spec.nodeName
{{- end -}}

{{- define "url-shortener.envFrom" -}}
- configMapRef:
    name: {{ include "url-shortener.configMapName" . }}
- secretRef:
    name: {{ include "url-shortener.secretName" . }}
{{- end -}}

{{/*
Migration command. Compiled JS, not `npm run migrate` — the npm script uses
tsx, which is a devDependency and absent from the production image.
*/}}
{{- define "url-shortener.migrateCommand" -}}
["node", "dist/infrastructure/db/migrate.js", "up"]
{{- end -}}
