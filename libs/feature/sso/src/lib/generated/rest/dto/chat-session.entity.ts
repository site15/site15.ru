import { ApiProperty } from '@nestjs/swagger';
import { ChatMessage } from './chat-message.entity';

export class ChatSession {
  @ApiProperty({
    type: 'string',
  })
  id!: string;
  @ApiProperty({
    type: 'string',
  })
  userId!: string;
  @ApiProperty({
    type: 'string',
    nullable: true,
  })
  tenantId!: string | null;
  @ApiProperty({
    type: 'string',
    format: 'date-time',
  })
  createdAt!: Date;
  @ApiProperty({
    type: 'string',
    format: 'date-time',
  })
  updatedAt!: Date;
  @ApiProperty({
    type: () => ChatMessage,
    isArray: true,
    required: false,
  })
  messages?: ChatMessage[];
}
