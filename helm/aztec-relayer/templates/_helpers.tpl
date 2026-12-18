{{- define "aztec-relayer.fullname" -}}
{{- printf "%s" .Release.Name | trunc 63 | trimSuffix "-" }}
{{- end }}

{{- define "aztec-relayer.selectorLabels" -}}
app.kubernetes.io/name: {{ .Chart.Name }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end }}

{{- define "aztec-relayer.labels" -}}
{{ include "aztec-relayer.selectorLabels" . }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end }}

{{- define "aztec-relayer.statePath" -}}
{{- printf "/data/relayer-%s.json" (lower .Values.relayVault) -}}
{{- end }}

{{- define "aztec-relayer.validate" -}}
{{- range $key := list "image" "l1RpcUrl" "aztecNodeUrl" "relayLedger" "relayVault" -}}
{{- if not (get $.Values $key) -}}{{- fail (printf "%s is required" $key) -}}{{- end -}}
{{- end -}}
{{- if not (regexMatch "(:[^/:]+|@sha256:[a-f0-9]{64})$" .Values.image) -}}
{{- fail "image must specify a tag or sha256 digest" -}}
{{- end -}}
{{- if or (not (regexMatch "^0x[0-9a-fA-F]{64}$" .Values.relayLedger)) (eq .Values.relayLedger "0x0000000000000000000000000000000000000000000000000000000000000000") -}}
{{- fail "relayLedger must be a nonzero Aztec address" -}}
{{- end -}}
{{- if or (not (regexMatch "^0x[0-9a-fA-F]{40}$" .Values.relayVault)) (eq .Values.relayVault "0x0000000000000000000000000000000000000000") -}}
{{- fail "relayVault must be a nonzero Ethereum address" -}}
{{- end -}}
{{- if and .Values.web3signerUrl .Values.privateKey -}}
{{- fail "set either web3signerUrl or privateKey, not both" -}}
{{- end -}}
{{- if .Values.web3signerUrl -}}
{{- if and .Values.relayerAddress .Values.addressConfigMap.name -}}
{{- fail "set either relayerAddress or addressConfigMap.name, not both" -}}
{{- end -}}
{{- if and (not .Values.relayerAddress) (not .Values.addressConfigMap.name) -}}
{{- fail "relayerAddress or addressConfigMap.name is required when web3signerUrl is set" -}}
{{- end -}}
{{- if and .Values.relayerAddress (or (not (regexMatch "^0x[0-9a-fA-F]{40}$" .Values.relayerAddress)) (eq .Values.relayerAddress "0x0000000000000000000000000000000000000000")) -}}
{{- fail "relayerAddress must be a nonzero Ethereum address" -}}
{{- end -}}
{{- else -}}
{{- if or .Values.relayerAddress .Values.addressConfigMap.name -}}
{{- fail "relayerAddress and addressConfigMap.name require web3signerUrl" -}}
{{- end -}}
{{- if or (not .Values.privateKey) (not (regexMatch "^0x[0-9a-fA-F]{64}$" .Values.privateKey)) (eq .Values.privateKey "0x0000000000000000000000000000000000000000000000000000000000000000") -}}
{{- fail "privateKey must be a nonzero 32-byte hex key when web3signerUrl is unset" -}}
{{- end -}}
{{- end -}}
{{- if and .Values.minRelayProfit (not (regexMatch "^[0-9]+$" (toString .Values.minRelayProfit))) -}}
{{- fail "minRelayProfit must be a nonnegative integer (use a quoted string)" -}}
{{- end -}}
{{- if .Values.prover.adminUrl -}}
{{- range $key := list "provingCostPerCheckpoint" "provingSeconds" -}}
{{- if not (regexMatch "^[0-9]+$" (toString (get $.Values.prover $key))) -}}
{{- fail (printf "prover.%s must be a nonnegative integer when prover.adminUrl is set (use quoted strings)" $key) -}}
{{- end -}}
{{- end -}}
{{- end -}}
{{- with .Values.predicate -}}
{{- if and (or .apiKey .verificationHash .chain) (not (and .apiKey .verificationHash .chain)) -}}
{{- fail "set all of predicate.apiKey, predicate.verificationHash and predicate.chain, or none" -}}
{{- end -}}
{{- end -}}
{{- end -}}
