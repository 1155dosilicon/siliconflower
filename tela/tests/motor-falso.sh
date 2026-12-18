#!/bin/sh
# Motor de mentira para os testes da tela: fala o protocolo de src/bridge.ts e não usa
# rede, configuração nem conversas de ninguém. Anota em $MOTOR_LOG como foi aberto.
[ -n "$MOTOR_LOG" ] && echo "$$ $*" >> "$MOTOR_LOG"
echo '{"type":"state","ready":true,"model":"falso","reasoning":"alto","mode":"programação","agent":null,"bypass":false,"tokens":"0","conversation":"conversa-1"}'
while read -r linha; do
  case $linha in
  *trabalhe*)
    # como o motor de verdade: cada comando numa sessão própria
    setsid sleep "$MOTOR_SONO" &
    echo '{"type":"tool_call","id":"1","name":"execute_command","args":"{\"command\":\"sleep\"}"}'
    ;;
  *teimoso*)
    echo '{"type":"text","text":"não saio"}'
    trap '' TERM HUP INT
    while :; do sleep 0.2; done
    ;;
  *'"send"'*)
    echo '{"type":"text","text":"resposta falsa"}'
    echo '{"type":"turn_end","cancelled":false}'
    ;;
  esac
done
# a entrada fechou: a tela foi embora
pkill -P $$
exit 0
